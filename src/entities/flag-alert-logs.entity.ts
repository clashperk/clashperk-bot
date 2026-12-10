export interface FlagAlertLogsEntity {
  guildId: string;
  name: string;
  roleId: string | null;
  useAutoRole: boolean;
  /** Also posts every new flag, one message per event or batch. */
  postNewFlags?: boolean;
  channelId: string;
  webhook: {
    id: string;
    token: string;
  } | null;
  updatedAt: Date;
  createdAt: Date;
}
