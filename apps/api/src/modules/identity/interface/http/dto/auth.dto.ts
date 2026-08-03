import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { PasswordPolicy } from '../../../domain/password-policy';

/**
 * Request/response shapes. These decorators are the source of the OpenAPI spec
 * the AI Studio frontend is generated from (§2.5), so the descriptions here are
 * documentation the frontend author actually reads, not decoration.
 */

/**
 * NOTE: every `@ApiProperty` below states its `type` explicitly.
 *
 * Swagger can infer it from `design:type` metadata, but the spec generator
 * runs under esbuild, which does not emit that metadata — the failure is an
 * opaque "circular dependency detected (property key: ...)" at generation
 * time. Stating the type keeps the spec independent of which transform runs.
 */

export class LogInDto {
  @ApiProperty({ type: String, example: 'priya@example.com' })
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiProperty({
    type: String,
    description: 'Plaintext password. Never logged (see LoggingModule redaction).',
  })
  @IsString()
  // No MinLength: rejecting a short password here would answer "is that even a
  // valid password for this account?" without a login attempt.
  @MaxLength(PasswordPolicy.MAX_LENGTH)
  password!: string;
}

export class ChangePasswordDto {
  @ApiProperty({
    type: String,
    description: 'The password being replaced. Required even for a forced rotation.',
  })
  @IsString()
  @MaxLength(PasswordPolicy.MAX_LENGTH)
  currentPassword!: string;

  @ApiProperty({
    type: String,
    minLength: PasswordPolicy.MIN_LENGTH,
    maxLength: PasswordPolicy.MAX_LENGTH,
  })
  @IsString()
  @MinLength(PasswordPolicy.MIN_LENGTH)
  @MaxLength(PasswordPolicy.MAX_LENGTH)
  newPassword!: string;
}

export class LogOutDto {
  @ApiProperty({
    type: Boolean,
    required: false,
    default: false,
    description: 'Sign out of every device, not just this one.',
  })
  @IsOptional()
  @IsBoolean()
  everywhere?: boolean;
}

/**
 * Declared BEFORE SessionResponse, which references it.
 *
 * `emitDecoratorMetadata` evaluates the referenced class when the decorator
 * runs, so a forward reference here is a temporal dead zone error at import
 * time, not a type error — the module simply fails to load.
 */
export class ActorResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String })
  email!: string;

  @ApiProperty({ type: String })
  displayName!: string;

  @ApiProperty({ type: String, enum: ['ADMIN', 'HR', 'EMPLOYEE'] })
  role!: string;

  @ApiProperty({ type: String, enum: ['PENDING', 'ACTIVE', 'DEACTIVATED'] })
  status!: string;

  @ApiProperty({
    isArray: true,
    type: String,
    description:
      'Capabilities granted to this role. The frontend should drive menu visibility from ' +
      'this list rather than from the role name — the two axes of authority do not form a ' +
      'hierarchy (§1.2).',
  })
  capabilities!: string[];
}

export class SessionResponse {
  @ApiProperty({
    type: String,
    description: 'Bearer token. Hold in memory only — never localStorage (§2.5).',
  })
  accessToken!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  accessTokenExpiresAt!: string;

  @ApiProperty({
    type: Boolean,
    description:
      'When true, every endpoint except password change and logout returns 412 with code ' +
      '`auth.password_change_required` until the password is rotated.',
  })
  mustChangePassword!: boolean;

  @ApiProperty({ type: () => ActorResponse })
  user!: ActorResponse;
}
