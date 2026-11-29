import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  Min,
} from 'class-validator';

export class EmitSaleEcfDto {
  @IsString()
  @IsIn(['31', '32'])
  ecfType: '31' | '32';

  @IsOptional()
  @IsString()
  @MaxLength(30)
  buyerTaxId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  buyerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  buyerAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  buyerPhone?: string;
}

export class IssueCreditNoteDto {
  @IsInt()
  @IsIn([1, 2, 3, 4])
  modificationReasonId: 1 | 2 | 3 | 4;

  @IsString()
  @MaxLength(250)
  modificationReasonDesc: string;

  @IsOptional()
  @IsNumber()
  @Min(0.01)
  customAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  customItemDescription?: string;
}

export class ConfigureHistratosWebhookDto {
  @IsInt()
  @IsIn([1, 2])
  eventType: 1 | 2;

  @IsUrl({ require_tld: false })
  url: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  authHeaderName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  authSecret?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @IsOptional()
  @IsBoolean()
  includePdf?: boolean;
}

export class TestHistratosWebhookDto {
  @IsOptional()
  @IsInt()
  @IsIn([1, 2])
  eventType?: 1 | 2;

  @IsUrl({ require_tld: false })
  url: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  authHeaderName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  authSecret?: string;

  @IsOptional()
  @IsInt()
  documentId?: number;
}
