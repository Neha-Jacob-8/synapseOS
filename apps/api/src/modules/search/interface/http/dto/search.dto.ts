import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { WorkspaceScopedQueryDto } from '../../../../../shared/auth';
import { SEARCH_ENTITY_TYPES } from '../../../domain/rank-fusion';

export class SearchQueryDto extends WorkspaceScopedQueryDto {
  @ApiProperty({
    type: String,
    maxLength: 400,
    description:
      'Supports web-search syntax: "quoted phrases", OR, and a leading - to exclude. ' +
      'Malformed input is tolerated rather than rejected.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  q!: string;

  @ApiPropertyOptional({
    type: String,
    isArray: true,
    enum: SEARCH_ENTITY_TYPES,
    description:
      'Omit to search everything. Repeat to combine: ?type=TASK&type=MEETING. ' +
      'MEETING hits match the title or transcript.',
  })
  @IsOptional()
  // A single `?type=TASK` arrives as a string, not an array.
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsIn(SEARCH_ENTITY_TYPES, { each: true })
  @Type(() => String)
  type?: (typeof SEARCH_ENTITY_TYPES)[number][];

  @ApiPropertyOptional({ type: Number, default: 20, minimum: 1, maximum: 50 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class SearchHitResponse {
  @ApiProperty({ type: String, enum: SEARCH_ENTITY_TYPES })
  entityType!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  entityId!: string;

  @ApiProperty({ type: String })
  title!: string;

  @ApiProperty({
    type: String,
    description:
      'Excerpt around the match. Matched terms are wrapped in <mark> when the keyword ' +
      'branch found this hit. Treat as TEXT and escape it — do not render as raw HTML.',
  })
  snippet!: string;

  @ApiProperty({
    type: String,
    isArray: true,
    description:
      'Which retrievers found this. Both means the keyword and semantic branches agreed, ' +
      'which is the strongest relevance signal available.',
  })
  matchedBy!: string[];

  @ApiProperty({
    type: Number,
    description: 'Reciprocal-rank-fusion score. Comparable within one response only.',
  })
  score!: number;
}

export class SearchResponse {
  @ApiProperty({ type: () => SearchHitResponse, isArray: true })
  hits!: SearchHitResponse[];

  @ApiProperty({
    type: Boolean,
    description:
      'False when no embedding provider is configured — results are keyword-only. Worth ' +
      'showing the user, since it changes what "no results" means.',
  })
  semanticEnabled!: boolean;
}
