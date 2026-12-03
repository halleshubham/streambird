import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class CreateStreamDto {
  /**
   * Optional when the stream's brand kit has a default title (blank or omitted = take the kit's, see
   * StreamsService.resolveText); otherwise the server answers 400 "A title is required".
   */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  /** Blank or omitted = the brand kit's default description, if it has one. */
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsISO8601()
  scheduledAt?: string;

  /** Only meaningful to providers that support it (YouTube) -- see BroadcastMeta. */
  @IsOptional()
  @IsIn(['public', 'unlisted', 'private'])
  visibility?: 'public' | 'unlisted' | 'private';

  /** 'landscape' (16:9, default) or 'portrait' (9:16 vertical). One encode goes to every destination, so it applies to all of them. */
  @IsOptional()
  @IsIn(['landscape', 'portrait'])
  orientation?: 'landscape' | 'portrait';

  /**
   * Which brand kit a stream uses: omitted = each destination's kit, else the account default kit; a kit id = that kit;
   * null = no kit at all (the host chose "No brand kit": no kit thumbnail and no default text). It decides the thumbnail
   * a stream without its own gets AND the default title/description a blank title/description takes.
   */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  thumbnailBrandKitId?: string | null;

  /**
   * Record only: open the studio and record to the host's own computer, with no platform destination (needs a plan with
   * recording). Optional; omitted/false = the usual go live, byte for byte. With true, `destinationConnectionIds` may be
   * omitted or empty (any destination is refused with 422). Fields that mean nothing without a platform (`description`,
   * `visibility`, `scheduledAt`) are accepted and ignored, not rejected, so the request stays additive; `title`, `orientation`
   * and `thumbnailBrandKitId` (which kit supplies a blank title) still apply.
   */
  @IsOptional()
  @IsBoolean()
  recordOnly?: boolean;

  /** Required (min 1) unless `recordOnly` is true. */
  @ValidateIf((o: CreateStreamDto) => o.recordOnly !== true)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50) // matches Cloudflare's per-live-input output ceiling
  @IsUUID('4', { each: true })
  @Type(() => String)
  destinationConnectionIds?: string[];
}
