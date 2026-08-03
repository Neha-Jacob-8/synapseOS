import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsIn, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateAccountDto {
  @ApiProperty({ type: String, example: 'priya@example.com' })
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiProperty({ type: String, example: 'Priya Raman' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  displayName!: string;

  /**
   * ADMIN is absent on purpose. Nobody creates an Admin through the API — the
   * first is seeded, and there is no endpoint that mints administrative
   * authority. Leaving it out of the enum means the OpenAPI spec says so too.
   */
  @ApiProperty({ type: String, enum: ['HR', 'EMPLOYEE'] })
  @IsIn(['HR', 'EMPLOYEE'])
  role!: 'HR' | 'EMPLOYEE';
}

export class TemporaryCredentialResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  userId!: string;

  @ApiProperty({
    type: String,
    description:
      'Shown exactly once. It is stored only as an Argon2id hash, so it cannot be retrieved ' +
      'again — a lost temporary password needs a fresh reset. Deliver it out of band.',
  })
  temporaryPassword!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: string;
}

export class AccountResponse {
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

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  deactivatedAt!: string | null;
}
