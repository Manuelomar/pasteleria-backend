export interface HistratosApiMessage {
  code?: number;
  msg?: string;
  stop?: boolean;
  type?: string;
  Code?: number;
  Msg?: string;
  Stop?: boolean;
  Type?: string;
}

export interface HistratosPaginationInfo {
  totalCount: number;
  pageNumber: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface HistratosStandardResponse<T> {
  data: T | null;
  messages?: HistratosApiMessage[];
  message?: HistratosApiMessage[];
  paginationInfo?: HistratosPaginationInfo;
  errors?: Record<string, string[]>;
  title?: string;
  detail?: string;
}

export interface HistratosPaginatedResponse<T>
  extends HistratosStandardResponse<T[]> {}

export interface HistratosLoginCompany {
  id: number;
  razonSocial: string;
  nombreComercial?: string | null;
  rnc?: string | null;
}

export interface HistratosLoginResponse {
  token: string | null;
  refreshToken?: string | null;
  messages?: HistratosApiMessage[];
  userCompanies?: HistratosLoginCompany[];
  id?: number;
  nombre?: string;
  loginName?: string;
  tipo?: string;
  bloqueado?: boolean;
}

export interface HistratosApiKeyData {
  apiKey: string;
  warning?: string;
}

export interface HistratosSecuenciaItem {
  id: number;
  idEmpresa?: number;
  idTipoEcf: number;
  codigoTipoEcf: string;
  nombreTipoEcf?: string;
  inicioSecuencia: number;
  finSecuencia: number;
  secuenciaActual: number;
  fechaExpiracion?: string | null;
  bloqueado?: boolean;
}

export interface HistratosReserveSequenceData {
  ecf: string;
  fechaExpiracion?: string | null;
}

export interface HistratosCompanyCertificate {
  tienePrivateKey?: boolean;
  fechaExpira?: string | null;
  serialNumber?: string | null;
  subject?: string | null;
}

export interface HistratosCompanyResponse {
  id?: number;
  idEmpresa?: number;
  razonSocial?: string;
  nombreComercial?: string;
  rnc?: string;
  direccion?: string;
  telefono?: string;
  certificado?: HistratosCompanyCertificate | null;
  messages?: HistratosApiMessage[];
}

export interface HistratosSignInvoiceItem {
  NumeroLinea: number;
  ArticuloDescripcion: string;
  ServicioInd: '1' | '2';
  CantidadArticulo: number;
  UnidadMedida: string;
  PrecioUnitario: number;
  MontoArticulo: number;
  TipoImpuesto: 1 | 2 | 3 | 4;
  MontoDescontado?: number;
}

export interface HistratosSignInvoicePayment {
  Tipo: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  Monto: number;
}

export interface HistratosSignInvoiceAdjustment {
  TipoAjuste: 'D' | 'R';
  TipoValor: '$' | '%';
  CategoriaImpuesto: 1 | 2 | 3 | 4;
  Valor: number;
  DescripcionAjuste?: string;
}

export interface HistratosSignInvoiceRequest {
  NumeroFactura?: number;
  Ecf: string;
  TipoEcf: string;
  RncVendedor: string;
  CodigoVendedor?: string;
  SecuenciaFechaExp?: string | null;
  FechaExpedicion: string;
  FechaLimitePago?: string;
  MontoImpuestoInd: 0 | 1;
  TipoIngreso: string;
  CondicionPago: '1' | '2' | '3';
  TipoMoneda: 'DOP' | 'USD' | 'EUR';
  TasaIntercambio: number;
  MontoTotalFacturado: number;
  MontoTotalImpuesto: number;
  RncComprador?: string | null;
  DniExtrajero?: string | null;
  NombreNegocioComprador?: string | null;
  DireccionComprador?: string | null;
  CelularComprador?: string | null;
  NotaCreditoInd?: 0 | 1;
  NcfModificado?: string;
  NcfFechaModificacion?: string;
  RazonModificacionId?: number;
  RazonModificacionDesc?: string;
  Articulos: HistratosSignInvoiceItem[];
  Pagos?: HistratosSignInvoicePayment[];
  AjusteFactura?: HistratosSignInvoiceAdjustment[];
}

export interface HistratosSignValidationResult {
  message?: string;
  field?: string;
}

export interface HistratosSignInvoiceResponse {
  responses?: {
    fecha: string;
    codigoSeguridad: string;
    qrurl: string;
    xml: string;
  } | null;
  validationEcf?: {
    validationResults?: HistratosSignValidationResult[];
  } | null;
  messages?: HistratosApiMessage[];
  message?: HistratosApiMessage[];
}

export interface HistratosInvoiceStatusResponse {
  ecf: string | null;
  status: number | null;
  statusName: string | null;
  customMessage?: {
    message?: string | null;
  } | null;
}

export interface HistratosDocumentItem {
  idDocumento: number;
  idEmpresa?: number;
  ecf: string;
  tipoEcf?: string;
  codigoTipoEcf?: string;
  rncEmisor?: string;
  rncComprador?: string;
  nombreComprador?: string;
  fechaEmision?: string;
  fechaFirma?: string;
  montoTotal?: number;
  montoItbis?: number;
  statusName?: string;
  idStatusDocumento?: number;
  codigoSeguridad?: string;
  tipoDeFuente?: string;
}

export interface HistratosTrackingResponseItem {
  sec?: number;
  idDocumento?: number;
  ecf?: string;
  estado?: string;
  codigo?: string;
  mensaje?: string;
  numeroSeguimiento?: string | null;
  secuenciaUsada?: boolean | null;
  fechaRespuesta?: string;
}

export interface HistratosWebhookConfigItem {
  id?: number;
  idEmpresa?: number;
  rnc?: string;
  tipoEvento?: number;
  url?: string;
  authHeaderName?: string;
  hasSecret?: boolean;
  activo?: boolean;
  incluirPdf?: boolean;
}

export interface HistratosWebhookTestResult {
  success: boolean;
  responseStatusCode?: number | null;
  errorMessage?: string | null;
  durationMs?: number;
}

export interface HistratosEstatusDgiiWebhookPayload {
  Evento: string;
  IdDocumento?: number;
  Ecf?: string;
  RncEmisor?: string;
  RncVendedor?: string;
  TipoEcf?: string;
  EstadoAnterior?: string;
  Estado?: string;
  NumeroRastreo?: string;
  SecuenciaUtilizada?: boolean;
  FechaEstado?: string;
  Mensajes?: Array<{
    Codigo?: string;
    Descripcion?: string;
  }>;
}
