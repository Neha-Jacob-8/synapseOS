import { ApiProperty } from '@nestjs/swagger';

export class AuditEntryResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({
    type: String,
    enum: [
      'WORKSPACE_ELEVATED_ACCESS',
      'ACCOUNT_CREATED',
      'ACCOUNT_ACTIVATED',
      'ACCOUNT_DEACTIVATED',
      'CREDENTIAL_RESET',
      'PASSWORD_CHANGED',
      'SESSION_REUSE_DETECTED',
    ],
  })
  action!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  actorUserId!: string;

  @ApiProperty({ type: String })
  actorDisplayName!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  subjectUserId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  subjectDisplayName!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Reason given for elevated access. Blank is allowed, and worth asking about.',
  })
  justification!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Matches the `x-request-id` header, so an entry ties back to its log lines.',
  })
  correlationId!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  occurredAt!: string;
}
