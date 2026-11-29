import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  HistratosApiKeyData,
  HistratosApiMessage,
  HistratosCompanyResponse,
  HistratosDocumentItem,
  HistratosInvoiceStatusResponse,
  HistratosLoginCompany,
  HistratosLoginResponse,
  HistratosPaginatedResponse,
  HistratosReserveSequenceData,
  HistratosSecuenciaItem,
  HistratosSignInvoiceRequest,
  HistratosSignInvoiceResponse,
  HistratosStandardResponse,
  HistratosTrackingResponseItem,
  HistratosWebhookConfigItem,
  HistratosWebhookTestResult,
} from '../interfaces/histratos-api.interface';

interface NormalizedMessage {
  msg: string;
  stop: boolean;
  type: string;
}

export interface HistratosBinaryResponse {
  buffer: Buffer;
  contentType: string;
  filename: string;
}

@Injectable()
export class HistratosClientService {
  private readonly logger = new Logger(HistratosClientService.name);
  private cachedToken: string | null = null;
  private cachedTokenExpMs = 0;
  private cachedCompanies: HistratosLoginCompany[] = [];
  private loginInFlight: Promise<HistratosLoginResponse> | null = null;

  constructor(private readonly configService: ConfigService) {}

  isEnabled(): boolean {
    const raw = (this.configService.get<string>('HISTRATOS_ENABLED') ?? 'false')
      .trim()
      .toLowerCase();
    return raw === 'true' || raw === '1';
  }

  getBaseUrl(): string {
    const raw =
      this.configService.get<string>('HISTRATOS_BASE_URL') ??
      'https://dev-fe.histratos.net/BackOffice/api/v1';
    return raw.trim().replace(/\/+$/, '');
  }

  getEnvironmentName(): 'dev' | 'prod' {
    return this.getBaseUrl().includes('prod-fe.histratos.net') ? 'prod' : 'dev';
  }

  getConfiguredUsername(): string {
    return (this.configService.get<string>('HISTRATOS_USERNAME') ?? '').trim();
  }

  getConfiguredPassword(): string {
    return this.configService.get<string>('HISTRATOS_PASSWORD') ?? '';
  }

  getConfiguredApiKey(): string {
    return (this.configService.get<string>('HISTRATOS_API_KEY') ?? '').trim();
  }

  getConfiguredRnc(): string {
    return (
      this.configService.get<string>('HISTRATOS_RNC') ?? '01800426387'
    )
      .trim()
      .replace(/\D/g, '');
  }

  getConfiguredEmpresaId(): number | null {
    const raw = (this.configService.get<string>('HISTRATOS_EMPRESA_ID') ?? '').trim();
    if (!raw) {
      return this.cachedCompanies[0]?.id ?? null;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  getDefaultIncomeType(): string {
    return (
      this.configService.get<string>('HISTRATOS_DEFAULT_INCOME_TYPE') ?? '01'
    ).trim();
  }

  isConfigured(): boolean {
    return Boolean(
      this.isEnabled() &&
        this.getConfiguredUsername() &&
        this.getConfiguredPassword() &&
        this.getConfiguredApiKey(),
    );
  }

  getEnvironmentSummary() {
    const baseUrl = this.getBaseUrl();
    let host = baseUrl;
    try {
      host = new URL(baseUrl).host;
    } catch {
      host = baseUrl;
    }

    return {
      enabled: this.isEnabled(),
      configured: this.isConfigured(),
      environment: this.getEnvironmentName(),
      baseUrlHost: host,
      hasUsername: Boolean(this.getConfiguredUsername()),
      hasPassword: Boolean(this.getConfiguredPassword()),
      hasApiKey: Boolean(this.getConfiguredApiKey()),
      hasWebhookSecret: Boolean(
        (this.configService.get<string>('HISTRATOS_WEBHOOK_SECRETS') ?? '').trim(),
      ),
      empresaId: this.getConfiguredEmpresaId(),
      rnc: this.getConfiguredRnc(),
      cachedCompanies: this.cachedCompanies,
    };
  }

  private assertEnabledAndCredentials(): void {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException(
        'La integración con Histratos FE está deshabilitada (HISTRATOS_ENABLED=false).',
      );
    }
    if (!this.getConfiguredUsername() || !this.getConfiguredPassword()) {
      throw new ServiceUnavailableException(
        'Faltan credenciales de Histratos (HISTRATOS_USERNAME / HISTRATOS_PASSWORD).',
      );
    }
  }

  private decodeJwtExpMs(token: string): number {
    try {
      const parts = token.split('.');
      if (parts.length < 2) {
        return Date.now() + 60 * 60 * 1000;
      }
      const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const json = Buffer.from(normalized, 'base64').toString('utf8');
      const payload = JSON.parse(json) as { exp?: number };
      if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
        return payload.exp * 1000;
      }
    } catch {
      // Fallback safely when exp cannot be decoded
    }
    return Date.now() + 60 * 60 * 1000;
  }

  private normalizeMessages(
    body: {
      messages?: HistratosApiMessage[];
      message?: HistratosApiMessage[];
      errors?: Record<string, string[]>;
      title?: string;
      detail?: string;
    } | null,
  ): NormalizedMessage[] {
    if (!body) {
      return [];
    }
    const rawList = body.messages ?? body.message ?? [];
    const list: NormalizedMessage[] = rawList.map((m) => ({
      msg: String(m.msg ?? m.Msg ?? '').trim(),
      stop: Boolean(m.stop ?? m.Stop ?? false),
      type: String(m.type ?? m.Type ?? '').toLowerCase(),
    }));

    if (body.errors && typeof body.errors === 'object') {
      for (const [field, msgs] of Object.entries(body.errors)) {
        if (Array.isArray(msgs)) {
          for (const entry of msgs) {
            list.push({
              msg: `${field}: ${entry}`,
              stop: true,
              type: 'error',
            });
          }
        }
      }
    } else if (list.length === 0 && (body.detail || body.title)) {
      list.push({
        msg: String(body.detail ?? body.title ?? '').trim(),
        stop: true,
        type: 'error',
      });
    }

    return list;
  }

  private throwForFailedResponse(
    status: number,
    messages: NormalizedMessage[],
    fallbackLabel: string,
  ): never {
    const reason =
      messages
        .map((m) => m.msg)
        .filter(Boolean)
        .join(' | ') || `${fallbackLabel} (HTTP ${status})`;

    if (status === 422 || status === 400) {
      throw new UnprocessableEntityException(reason);
    }
    if (status >= 500) {
      throw new BadGatewayException(reason);
    }
    throw new HttpException(reason, status || HttpStatus.BAD_GATEWAY);
  }

  async login(force = false): Promise<HistratosLoginResponse> {
    this.assertEnabledAndCredentials();

    const now = Date.now();
    if (!force && this.cachedToken && now < this.cachedTokenExpMs - 60_000) {
      return {
        token: this.cachedToken,
        userCompanies: this.cachedCompanies,
      };
    }

    if (this.loginInFlight) {
      return this.loginInFlight;
    }

    this.loginInFlight = (async () => {
      const url = `${this.getBaseUrl()}/User/Login`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          LoginName: this.getConfiguredUsername(),
          Password: this.getConfiguredPassword(),
        }),
      });

      const body = (await response.json().catch(() => null)) as
        | HistratosLoginResponse
        | null;
      const messages = this.normalizeMessages(body);
      const stopped = messages.some((m) => m.stop);

      if (!response.ok || stopped || !body?.token) {
        this.cachedToken = null;
        this.cachedTokenExpMs = 0;
        this.throwForFailedResponse(
          response.status,
          messages,
          'Error autenticando en Histratos',
        );
      }

      this.cachedToken = body.token;
      this.cachedTokenExpMs = this.decodeJwtExpMs(body.token);
      if (Array.isArray(body.userCompanies)) {
        this.cachedCompanies = body.userCompanies;
      }

      return body;
    })();

    try {
      return await this.loginInFlight;
    } finally {
      this.loginInFlight = null;
    }
  }

  private async getValidJwt(forceRefresh = false): Promise<string> {
    const result = await this.login(forceRefresh);
    if (!result.token) {
      throw new ServiceUnavailableException('Histratos no devolvió token JWT.');
    }
    return result.token;
  }

  async resolveEmpresaId(): Promise<number> {
    const configured = this.getConfiguredEmpresaId();
    if (configured) {
      return configured;
    }
    const loginRes = await this.login(false);
    const firstId = loginRes.userCompanies?.[0]?.id;
    if (!firstId) {
      throw new ServiceUnavailableException(
        'No se encontró IdEmpresa en HISTRATOS_EMPRESA_ID ni en userCompanies del usuario.',
      );
    }
    return firstId;
  }

  private async requestJson<TResponse>(options: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    body?: unknown;
    requireJwt?: boolean;
    requireApiKey?: boolean;
    allowRetryOnExpiredToken?: boolean;
  }): Promise<TResponse> {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException(
        'La integración con Histratos FE está deshabilitada (HISTRATOS_ENABLED=false).',
      );
    }

    const requireJwt = options.requireJwt ?? true;
    const requireApiKey = options.requireApiKey ?? false;
    const allowRetry = options.allowRetryOnExpiredToken ?? true;

    const url = new URL(`${this.getBaseUrl()}${options.path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null && String(value) !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const buildHeaders = async (forceJwtRefresh: boolean): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {};
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      if (requireJwt) {
        const jwt = await this.getValidJwt(forceJwtRefresh);
        headers['Authorization'] = `Bearer ${jwt}`;
      }
      if (requireApiKey) {
        const apiKey = this.getConfiguredApiKey();
        if (!apiKey) {
          throw new ServiceUnavailableException(
            'Falta HISTRATOS_API_KEY en el servidor para ejecutar esta operación.',
          );
        }
        headers['X-Api-Key'] = apiKey;
      }
      return headers;
    };

    const execute = async (forceJwtRefresh: boolean) => {
      const headers = await buildHeaders(forceJwtRefresh);
      return fetch(url.toString(), {
        method: options.method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    };

    let response = await execute(false);
    const tokenExpiredHeader =
      response.headers.get('token-expired') ?? response.headers.get('Token-Expired');

    if (
      requireJwt &&
      allowRetry &&
      response.status === 403 &&
      tokenExpiredHeader?.toLowerCase() === 'true'
    ) {
      this.logger.warn(`JWT de Histratos expirado en ${options.path}; renovando sesión.`);
      response = await execute(true);
    }

    const parsedBody = (await response.json().catch(() => null)) as
      | (Record<string, unknown> & {
          messages?: HistratosApiMessage[];
          message?: HistratosApiMessage[];
          errors?: Record<string, string[]>;
          title?: string;
          detail?: string;
        })
      | null;

    const messages = this.normalizeMessages(parsedBody);
    const stopped = messages.some((m) => m.stop);

    if (!response.ok || stopped) {
      this.throwForFailedResponse(
        response.status,
        messages,
        `Error en Histratos ${options.method} ${options.path}`,
      );
    }

    return parsedBody as TResponse;
  }

  async testConnection() {
    const loginRes = await this.login(true);
    return {
      connected: true,
      environment: this.getEnvironmentName(),
      userId: loginRes.id ?? null,
      userName: loginRes.nombre ?? loginRes.loginName ?? null,
      companies: loginRes.userCompanies ?? [],
      tokenExpiresAt: this.cachedTokenExpMs
        ? new Date(this.cachedTokenExpMs).toISOString()
        : null,
    };
  }

  async generateApiKey(): Promise<HistratosApiKeyData> {
    const res = await this.requestJson<HistratosStandardResponse<HistratosApiKeyData>>({
      method: 'POST',
      path: '/User/MyApiKey',
      requireJwt: true,
      requireApiKey: false,
    });
    if (!res.data?.apiKey) {
      throw new BadGatewayException('Histratos no devolvió la API Key generada.');
    }
    return res.data;
  }

  async getCompany(idEmpresa?: number): Promise<HistratosCompanyResponse> {
    const resolvedId = idEmpresa ?? (await this.resolveEmpresaId());
    return this.requestJson<HistratosCompanyResponse>({
      method: 'GET',
      path: '/Company/GetCompanyById',
      query: { IdEmpresa: resolvedId },
      requireJwt: true,
      requireApiKey: false,
    });
  }

  async getSequences(
    pageIndex = 1,
    pageSize = 50,
    idEmpresa?: number,
  ): Promise<HistratosPaginatedResponse<HistratosSecuenciaItem>> {
    const resolvedId = idEmpresa ?? (await this.resolveEmpresaId());
    return this.requestJson<HistratosPaginatedResponse<HistratosSecuenciaItem>>({
      method: 'GET',
      path: '/Common/GetSecuencia',
      query: {
        IdEmpresa: resolvedId,
        PageIndex: pageIndex,
        PageSize: pageSize,
      },
      requireJwt: true,
      requireApiKey: false,
    });
  }

  async reserveNextSequence(
    idTipoEcf: number,
    idEmpresa?: number,
  ): Promise<HistratosReserveSequenceData> {
    const resolvedId = idEmpresa ?? (await this.resolveEmpresaId());
    const res = await this.requestJson<HistratosStandardResponse<HistratosReserveSequenceData>>({
      method: 'POST',
      path: '/Common/SecuenciaEcf',
      body: {
        IdEmpresa: resolvedId,
        IdTipoEcf: idTipoEcf,
      },
      requireJwt: true,
      requireApiKey: false,
    });
    if (!res.data?.ecf) {
      throw new UnprocessableEntityException(
        'Histratos no pudo asignar el siguiente e-NCF.',
      );
    }
    return res.data;
  }

  async signInvoice(
    payload: HistratosSignInvoiceRequest,
  ): Promise<HistratosSignInvoiceResponse> {
    const url = `${this.getBaseUrl()}/Sign/SignInvoice`;
    this.assertEnabledAndCredentials();
    const apiKey = this.getConfiguredApiKey();
    if (!apiKey) {
      throw new ServiceUnavailableException(
        'Falta HISTRATOS_API_KEY en el servidor para firmar comprobantes.',
      );
    }

    const sendOnce = async (forceJwtRefresh: boolean) => {
      const jwt = await this.getValidJwt(forceJwtRefresh);
      return fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
          'X-Api-Key': apiKey,
        },
        body: JSON.stringify(payload),
      });
    };

    let response = await sendOnce(false);
    const tokenExpiredHeader =
      response.headers.get('token-expired') ?? response.headers.get('Token-Expired');
    if (response.status === 403 && tokenExpiredHeader?.toLowerCase() === 'true') {
      response = await sendOnce(true);
    }

    const body = (await response.json().catch(() => null)) as
      | HistratosSignInvoiceResponse
      | null;
    const messages = this.normalizeMessages(
      body as {
        messages?: HistratosApiMessage[];
        message?: HistratosApiMessage[];
      } | null,
    );
    const validationReasons =
      body?.validationEcf?.validationResults
        ?.map((v) => v.message)
        .filter((v): v is string => Boolean(v)) ?? [];

    const stopped = messages.some((m) => m.stop);
    if (!response.ok || stopped || !body?.responses) {
      const combinedReason = [
        ...messages.map((m) => m.msg).filter(Boolean),
        ...validationReasons,
      ]
        .filter(Boolean)
        .join(' | ');
      throw new UnprocessableEntityException(
        combinedReason || `No se pudo firmar el e-CF en Histratos (HTTP ${response.status}).`,
      );
    }

    return body;
  }

  async getInvoiceStatus(
    rnc: string,
    ecf: string,
  ): Promise<HistratosInvoiceStatusResponse> {
    const url = new URL(`${this.getBaseUrl()}/Sign/GetInvoiceStatus`);
    url.searchParams.set('rnc', rnc);
    url.searchParams.set('ecf', ecf);

    const response = await fetch(url.toString(), { method: 'GET' });
    const body = (await response.json().catch(() => null)) as
      | HistratosInvoiceStatusResponse
      | null;
    if (!response.ok || !body) {
      throw new BadGatewayException(
        `Error consultando estado del e-CF ${ecf} (HTTP ${response.status}).`,
      );
    }
    return body;
  }

  async getDocuments(params: {
    pageIndex?: number;
    pageSize?: number;
    tipoDeFuente?: '' | 'E' | 'R';
    ecf?: string;
    rncEmisor?: string;
    fechaDesde?: string;
    fechaHasta?: string;
    idEmpresa?: number;
  }): Promise<HistratosPaginatedResponse<HistratosDocumentItem>> {
    const resolvedId = params.idEmpresa ?? (await this.resolveEmpresaId());
    try {
      return await this.requestJson<HistratosPaginatedResponse<HistratosDocumentItem>>({
        method: 'GET',
        path: '/Document/GetDocument',
        query: {
          idEmpresa: resolvedId,
          pageIndex: params.pageIndex ?? 1,
          pageSize: params.pageSize ?? 20,
          tipoDeFuente: params.tipoDeFuente ?? '',
          ecf: params.ecf,
          rncEmisor: params.rncEmisor,
          fechaDesde: params.fechaDesde,
          fechaHasta: params.fechaHasta,
        },
        requireJwt: true,
        requireApiKey: false,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message.toLowerCase() : '';
      if (msg.includes('no se encontraron') || msg.includes('sin resultados') || msg.includes('no existen')) {
        return {
          data: [],
          messages: [{ code: 0, msg: 'Sin documentos', stop: false, type: 'info' }],
          paginationInfo: {
            totalCount: 0,
            pageNumber: params.pageIndex ?? 1,
            pageSize: params.pageSize ?? 20,
            totalPages: 0,
            hasNextPage: false,
            hasPreviousPage: false,
          },
        };
      }
      throw error;
    }
  }

  async getTracking(params: {
    idDocumento?: number;
    ecf?: string;
    idEmpresa?: number;
  }): Promise<HistratosTrackingResponseItem[]> {
    const resolvedId = params.idEmpresa ?? (await this.resolveEmpresaId());
    const res = await this.requestJson<
      HistratosStandardResponse<HistratosTrackingResponseItem[]>
    >({
      method: 'GET',
      path: '/Tracking/GetResponseTracking',
      query: {
        IdEmpresa: resolvedId,
        IdDocumento: params.idDocumento,
        Ecf: params.ecf,
      },
      requireJwt: true,
      requireApiKey: false,
    });
    return Array.isArray(res.data) ? res.data : [];
  }

  async downloadPrintPdf(
    idDocumento: number,
    formato: 1 | 2 = 1,
    idEmpresa?: number,
  ): Promise<HistratosBinaryResponse> {
    const resolvedId = idEmpresa ?? (await this.resolveEmpresaId());
    const url = new URL(`${this.getBaseUrl()}/Common/PrintInvoice`);
    url.searchParams.set('IdEmpresa', String(resolvedId));
    url.searchParams.set('IdDocumento', String(idDocumento));
    url.searchParams.set('Formato', String(formato));

    let jwt = await this.getValidJwt(false);
    let response = await fetch(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (
      response.status === 403 &&
      (response.headers.get('token-expired') ?? '').toLowerCase() === 'true'
    ) {
      jwt = await this.getValidJwt(true);
      response = await fetch(url.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${jwt}` },
      });
    }

    if (!response.ok) {
      throw new HttpException(
        `No se pudo descargar el PDF del documento ${idDocumento}.`,
        response.status,
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: response.headers.get('content-type') ?? 'application/pdf',
      filename: `ecf-${idDocumento}-fmt${formato}.pdf`,
    };
  }

  async downloadInvoiceFile(
    idDocumento: number,
    format: 'json' | 'xml1' | 'xml2' = 'xml1',
    idEmpresa?: number,
  ): Promise<HistratosBinaryResponse> {
    const resolvedId = idEmpresa ?? (await this.resolveEmpresaId());
    const url = new URL(`${this.getBaseUrl()}/Common/GetFileInvoice`);
    url.searchParams.set('IdEmpresa', String(resolvedId));
    url.searchParams.set('IdDocumento', String(idDocumento));
    url.searchParams.set('Format', format);

    let jwt = await this.getValidJwt(false);
    let response = await fetch(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (
      response.status === 403 &&
      (response.headers.get('token-expired') ?? '').toLowerCase() === 'true'
    ) {
      jwt = await this.getValidJwt(true);
      response = await fetch(url.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${jwt}` },
      });
    }

    if (!response.ok) {
      throw new HttpException(
        `No se pudo descargar el archivo ${format} del documento ${idDocumento}.`,
        response.status,
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    const ext = format === 'json' ? 'json' : 'xml';
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType:
        response.headers.get('content-type') ??
        (format === 'json' ? 'application/json' : 'application/xml'),
      filename: `ecf-${idDocumento}.${ext}`,
    };
  }

  async getWebhooksByRnc(rnc?: string): Promise<HistratosWebhookConfigItem[]> {
    const resolvedRnc = rnc ?? this.getConfiguredRnc();
    const res = await this.requestJson<
      HistratosStandardResponse<HistratosWebhookConfigItem[] | HistratosWebhookConfigItem>
    >({
      method: 'GET',
      path: '/Webhooks/GetConfigByRnc',
      query: { Rnc: resolvedRnc },
      requireJwt: true,
      requireApiKey: true,
    });
    if (Array.isArray(res.data)) {
      return res.data;
    }
    return res.data ? [res.data] : [];
  }

  async configureWebhookByRnc(body: {
    rnc?: string;
    tipoEvento: 1 | 2;
    url: string;
    authHeaderName?: string;
    authSecret?: string;
    activo?: boolean;
    incluirPdf?: boolean;
  }): Promise<unknown> {
    const resolvedRnc = body.rnc ?? this.getConfiguredRnc();
    return this.requestJson<HistratosStandardResponse<unknown>>({
      method: 'POST',
      path: '/Webhooks/ConfigureByRnc',
      body: {
        Rnc: resolvedRnc,
        TipoEvento: body.tipoEvento,
        Url: body.url,
        AuthHeaderName: body.authHeaderName ?? 'X-Api-Key',
        ...(body.authSecret ? { AuthSecret: body.authSecret } : {}),
        Activo: body.activo ?? true,
        IncluirPdf: body.incluirPdf ?? false,
      },
      requireJwt: true,
      requireApiKey: true,
    });
  }

  async testWebhookConfig(body: {
    tipoEvento?: 1 | 2;
    url: string;
    authHeaderName?: string;
    authSecret?: string;
    idDocumento?: number;
    idEmpresa?: number;
  }): Promise<HistratosWebhookTestResult> {
    const resolvedId = body.idEmpresa ?? (await this.resolveEmpresaId());
    const res = await this.requestJson<HistratosStandardResponse<HistratosWebhookTestResult>>({
      method: 'POST',
      path: '/Webhooks/TestConfig',
      body: {
        IdEmpresa: resolvedId,
        TipoEvento: body.tipoEvento ?? 2,
        Url: body.url,
        AuthHeaderName: body.authHeaderName ?? 'X-Api-Key',
        ...(body.authSecret ? { AuthSecret: body.authSecret } : {}),
        ...(body.idDocumento ? { IdDocumento: body.idDocumento } : {}),
      },
      requireJwt: true,
      requireApiKey: false,
    });
    return (
      res.data ?? {
        success: false,
        errorMessage: 'Histratos no devolvió resultado de prueba.',
      }
    );
  }

  async getWebhookDeliveryLogs(
    pageIndex = 1,
    pageSize = 20,
    idEmpresa?: number,
  ): Promise<HistratosPaginatedResponse<Record<string, unknown>>> {
    const resolvedId = idEmpresa ?? (await this.resolveEmpresaId());
    return this.requestJson<HistratosPaginatedResponse<Record<string, unknown>>>({
      method: 'GET',
      path: '/Webhooks/GetDeliveryLogs',
      query: {
        IdEmpresa: resolvedId,
        PageIndex: pageIndex,
        PageSize: pageSize,
      },
      requireJwt: true,
      requireApiKey: false,
    });
  }
}
