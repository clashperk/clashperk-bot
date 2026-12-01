import { Collections } from '@app/constants';
import {
  TicketEntity,
  TicketGuildSettingsEntity,
  TicketPanelEntity,
  TicketPanelPostEntity
} from '@app/entities';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CategoryChannel,
  ContainerBuilder,
  DiscordAPIError,
  EmbedBuilder,
  Guild,
  GuildChannel,
  MessageFlags,
  PermissionOverwriteOptions,
  PermissionsString,
  RESTJSONErrorCodes,
  TextChannel,
  TextDisplayBuilder
} from 'discord.js';
import { ObjectId, WithId } from 'mongodb';
import { AxiosError } from 'axios';
import { api } from '../api/axios.js';
import type { Client } from './client.js';

const REDIS_KEY = (channelId: string) => `ticket:autosleep:${channelId}`;

/** A ticket can't work without these. Manage Roles lets the bot set the channel's overrides. */
export const TICKET_REQUIRED_PERMISSIONS: PermissionsString[] = [
  'ViewChannel',
  'SendMessages',
  'EmbedLinks',
  'ReadMessageHistory',
  'ManageChannels',
  'ManageRoles'
];
// Discord only lets the bot grant what it has, so each override drops what it's missing.
export const TICKET_BOT_PERMISSIONS: PermissionsString[] = [
  'ViewChannel',
  'SendMessages',
  'AttachFiles',
  'EmbedLinks',
  'ReadMessageHistory',
  'ManageMessages',
  'ManageChannels',
  'CreatePrivateThreads',
  'SendMessagesInThreads',
  'MentionEveryone'
];
export const TICKET_CREATOR_PERMISSIONS: PermissionsString[] = [
  'ViewChannel',
  'SendMessages',
  'AttachFiles',
  'EmbedLinks',
  'ReadMessageHistory'
];
export const TICKET_STAFF_PERMISSIONS: PermissionsString[] = [
  ...TICKET_CREATOR_PERMISSIONS,
  'ManageMessages',
  'ManageChannels'
];
export const TICKET_VIEWER_PERMISSIONS: PermissionsString[] = [
  'ViewChannel',
  'SendMessages',
  'ReadMessageHistory'
];

// The change stream posts at once. The sweep retries what it missed, but not stale requests.
const POST_SWEEP_RATE = 5 * 60 * 1000;
const POST_GRACE = 30 * 1000;
const POST_MAX_AGE = 60 * 60 * 1000;
const UNPOSTABLE = new Set<number>([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MissingPermissions
]);

const CLOSE_ERROR_TEXT: Record<number, string> = {
  404: 'That ticket no longer exists.',
  409: 'This ticket is already closed.'
};

export class TicketHandler {
  // Open auto-sleep ticket channels in this cluster's guilds, so most messages skip Redis.
  private autoSleepChannels = new Set<string>();
  private autoSleepLoaded = false;
  private readonly posting = new Set<string>();

  public constructor(private readonly client: Client) {}

  public init() {
    setInterval(() => this.processSleepQueue(), 5 * 60 * 1000);
    void this.loadAutoSleepChannels();
  }

  private async loadAutoSleepChannels() {
    const tickets = await this.tickets
      .find(
        {
          guildId: { $in: [...this.client.guilds.cache.keys()] },
          status: 'open',
          autoSleepAt: { $type: 'date' }
        },
        { projection: { channelId: 1 } }
      )
      .toArray()
      .catch(() => null);
    if (!tickets) return;

    for (const { channelId } of tickets) this.autoSleepChannels.add(channelId);
    this.autoSleepLoaded = true;
  }

  private get tickets() {
    return this.client.db.collection<TicketEntity>(Collections.TICKETS);
  }

  public async getPanel(guildId: string, name: string) {
    return this.client.db
      .collection<TicketPanelEntity>(Collections.TICKET_PANELS)
      .findOne({ guildId, name });
  }

  /** The panel message: its embed, then button rows of 5. */
  public panelMessage(panel: WithId<TicketPanelEntity>) {
    return { embeds: [this.panelEmbed(panel)], components: this.panelComponents(panel) };
  }

  private panelEmbed(panel: WithId<TicketPanelEntity>) {
    const embed = new EmbedBuilder().setColor(panel.embed.color ?? 0x5865f2);

    if (panel.embed.title) embed.setTitle(panel.embed.title);
    if (panel.embed.description) embed.setDescription(panel.embed.description);
    if (panel.embed.imageUrl) embed.setImage(panel.embed.imageUrl);
    if (panel.embed.thumbnailUrl) embed.setThumbnail(panel.embed.thumbnailUrl);
    if (panel.embed.footerText) embed.setFooter({ text: panel.embed.footerText });

    return embed;
  }

  private panelComponents(panel: WithId<TicketPanelEntity>): ActionRowBuilder<ButtonBuilder>[] {
    const createId = this.client.redis.createCustomId.bind(this.client.redis);
    const useButtonMode =
      (panel.displayMode ?? 'menu') === 'buttons' &&
      panel.ticketTypes.length > 0 &&
      panel.ticketTypes.length <= 5;

    const ticketButtons: ButtonBuilder[] = useButtonMode
      ? panel.ticketTypes.map((type) => {
          // No `action`: with it the ID passes 100 chars and lands in Redis with a TTL.
          const customId = createId({
            cmd: 'ticket-open',
            pid: panel._id.toHexString(),
            bid: type.id,
            defer: false
          });
          const btn = new ButtonBuilder()
            .setCustomId(customId)
            .setLabel(type.label)
            .setStyle(type.buttonStyle ?? ButtonStyle.Primary);
          if (type.emoji) btn.setEmoji(type.emoji);
          return btn;
        })
      : (() => {
          const customId = createId({
            cmd: 'ticket-open',
            action: 'open',
            pid: panel._id.toHexString(),
            defer: false
          });
          const cfg = panel.button ?? {
            label: 'Create Ticket',
            emoji: '📩',
            style: ButtonStyle.Primary
          };
          const btn = new ButtonBuilder()
            .setCustomId(customId)
            .setLabel(cfg.label)
            .setStyle(cfg.style ?? ButtonStyle.Primary);
          if (cfg.emoji) btn.setEmoji(cfg.emoji);
          return [btn];
        })();

    const extraBuilt = (panel.extraButtons ?? []).map((eb) => {
      if (eb.url) {
        const b = new ButtonBuilder().setURL(eb.url).setLabel(eb.label).setStyle(ButtonStyle.Link);
        if (eb.emoji) b.setEmoji(eb.emoji);
        return b;
      }
      const b = new ButtonBuilder()
        .setCustomId(createId({ cmd: eb.cmd!, ...eb.args, ephemeral: true, defer: false }))
        .setLabel(eb.label)
        .setStyle(eb.style ?? ButtonStyle.Secondary);
      if (eb.emoji) b.setEmoji(eb.emoji);
      return b;
    });

    const chunk = (btns: ButtonBuilder[]) => {
      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      for (let i = 0; i < btns.length; i += 5)
        rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...btns.slice(i, i + 5)));
      return rows;
    };

    if (!extraBuilt.length) return chunk(ticketButtons);

    if ((panel.extraButtonsPlacement ?? 'row') === 'row') {
      return chunk([...ticketButtons, ...extraBuilt]);
    }
    return [...chunk(ticketButtons), ...chunk(extraBuilt)];
  }

  /** Posts panels requested from the dashboard. Production only, like giveaways. */
  public watchPanelPosts() {
    this.client.changeStreams.on<TicketPanelPostEntity>(
      Collections.TICKET_PANEL_POSTS,
      { operationType: 'insert' },
      (change) => {
        if (change.operationType === 'insert') void this.postPanel(change.fullDocument);
      }
    );
    setInterval(() => this.sweepPanelPosts(), POST_SWEEP_RATE).unref();
  }

  private async sweepPanelPosts() {
    if (this.client.inMaintenance) return;
    const now = Date.now();
    const pending = await this.panelPosts
      .find({
        status: 'pending',
        createdAt: { $gt: new Date(now - POST_MAX_AGE), $lt: new Date(now - POST_GRACE) }
      })
      .toArray();
    for (const post of pending) await this.postPanel(post);
  }

  private async postPanel(post: TicketPanelPostEntity) {
    const postId = post._id.toHexString();
    if (post.status !== 'pending' || this.posting.has(postId)) return;
    if (!this.client.ownsServerRecord(post.guildId, post.applicationId)) return;
    this.posting.add(postId);

    try {
      const panel = await this.client.db
        .collection<TicketPanelEntity>(Collections.TICKET_PANELS)
        .findOne({ _id: new ObjectId(post.panelId), guildId: post.guildId });
      if (!panel) return await this.finishPost(post, { error: 'panel_deleted' });

      if (!this.client.channels.cache.has(post.channelId)) {
        return await this.finishPost(post, { error: 'missing_channel' });
      }
      const channel = this.client.postableChannel(post.channelId, ['EmbedLinks']);
      if (!channel) return await this.finishPost(post, { error: 'missing_permissions' });

      const message = await channel.send(this.panelMessage(panel));
      await this.finishPost(post, { messageId: message.id });
    } catch (error) {
      if (error instanceof DiscordAPIError && UNPOSTABLE.has(Number(error.code))) {
        const missing = error.code === RESTJSONErrorCodes.UnknownChannel;
        return await this.finishPost(post, {
          error: missing ? 'missing_channel' : 'missing_permissions'
        });
      }
      // Anything else stays pending for the sweep.
      this.client.logger.error(error, { label: 'TICKET_POST' });
    } finally {
      this.posting.delete(postId);
    }
  }

  private finishPost(
    post: TicketPanelPostEntity,
    result: { messageId: string } | { error: NonNullable<TicketPanelPostEntity['error']> }
  ) {
    const set =
      'messageId' in result
        ? { status: 'posted' as const, messageId: result.messageId, postedAt: new Date() }
        : { status: 'failed' as const, error: result.error };
    return this.panelPosts.updateOne({ _id: post._id, status: 'pending' }, { $set: set });
  }

  private get panelPosts() {
    return this.client.db.collection<TicketPanelPostEntity>(Collections.TICKET_PANEL_POSTS);
  }

  private async getPanelAndType(ticket: TicketEntity) {
    const panel = await this.client.db
      .collection<TicketPanelEntity>(Collections.TICKET_PANELS)
      .findOne({ _id: new ObjectId(ticket.panelId) });
    return { panel, btn: panel?.ticketTypes.find((t) => t.id === ticket.buttonId) };
  }

  /** Atomic per-guild counter. `$max` seeds it from existing tickets the first time. */
  public async nextTicketCount(guildId: string) {
    const latest = await this.tickets.findOne(
      { guildId },
      { sort: { count: -1 }, projection: { count: 1 } }
    );
    const settings = await this.client.db
      .collection<TicketGuildSettingsEntity>(Collections.TICKET_SETTINGS)
      .findOneAndUpdate(
        { guildId },
        [
          {
            $set: {
              guildId,
              ticketCount: {
                $add: [{ $max: [{ $ifNull: ['$ticketCount', 0] }, latest?.count ?? 0] }, 1]
              }
            }
          }
        ],
        { upsert: true, returnDocument: 'after' }
      );
    return settings!.ticketCount!;
  }

  public async setAutoSleepCache(channelId: string, creatorId: string, autoSleepHours: number) {
    this.autoSleepChannels.add(channelId);
    await this.client.redis.connection.set(REDIS_KEY(channelId), `${creatorId}:${autoSleepHours}`, {
      EX: autoSleepHours * 60 * 60
    });
  }

  private async clearAutoSleep(channelId: string) {
    this.autoSleepChannels.delete(channelId);
    await this.client.redis.connection.del(REDIS_KEY(channelId));
  }

  public async resetAutoSleep(channelId: string, userId: string) {
    // Until the set has loaded, every channel is looked up so no reset is missed.
    if (this.autoSleepLoaded && !this.autoSleepChannels.has(channelId)) return;

    const raw = await this.client.redis.connection.get(REDIS_KEY(channelId));
    if (!raw) return;

    const [creatorId, hoursStr] = raw.split(':');
    if (creatorId !== userId) return;

    const hours = Number(hoursStr);
    await this.client.redis.connection.expire(REDIS_KEY(channelId), hours * 60 * 60);
  }

  /** Closes the record of a ticket whose channel was deleted outside the bot. */
  public async markChannelDeleted(channelId: string) {
    const ticket = await this.tickets.findOneAndUpdate(
      { channelId, status: { $ne: 'closed' } },
      {
        $set: { status: 'closed', closedAt: new Date(), updatedAt: new Date() },
        $unset: { autoSleepAt: '' }
      }
    );
    if (!ticket) return;

    await this.clearAutoSleep(channelId);
    const guild = this.client.guilds.cache.get(ticket.guildId);
    const { panel, btn } = await this.getPanelAndType(ticket);
    await this.logStatusChange(panel, ticket, 'Closed', ticket.status, 'closed', null);
    if (!guild) return;
    await this.revertCreatorRoles(guild, ticket, btn);
    await this.notifySubscribers(guild, ticket, 'was closed (its channel was deleted)');
  }

  /** The API closes it, as the dashboard does: transcript, role changes, DMs and the channel. */
  public async closeTicket(
    ticket: WithId<TicketEntity>,
    closedBy: string,
    reply: (text: string) => Promise<unknown>
  ) {
    await reply('Closing ticket… saving the transcript.');
    try {
      await api.tickets.closeTicket(
        { guildId: ticket.guildId, ticketId: ticket._id.toHexString() },
        { headers: { 'x-user-id': closedBy } }
      );
    } catch (error) {
      const status = (error as AxiosError).response?.status;
      await reply(
        CLOSE_ERROR_TEXT[status ?? 0] ?? 'Could not close the ticket. Try again in a minute.'
      ).catch(() => null);
      return;
    }
    await this.clearAutoSleep(ticket.channelId);
  }

  /** `sleptBy` is null for auto-sleep. */
  public async sleepTicket(
    ticket: WithId<TicketEntity>,
    channel: TextChannel,
    sleptBy: string | null
  ) {
    const { panel, btn } = await this.getPanelAndType(ticket);

    await channel.permissionOverwrites
      .edit(ticket.creatorId, { SendMessages: false, ViewChannel: true })
      .catch(() => null);

    const sleepCat = btn?.sleepCategoryId
      ? (channel.guild.channels.cache.get(btn.sleepCategoryId) as CategoryChannel | undefined)
      : undefined;
    if (sleepCat) await channel.setParent(sleepCat, { lockPermissions: false }).catch(() => null);

    await this.tickets.updateOne(
      { _id: ticket._id },
      { $set: { status: 'sleep', updatedAt: new Date() }, $unset: { autoSleepAt: '' } }
    );
    await this.clearAutoSleep(ticket.channelId);

    await channel
      .send({
        content: sleptBy
          ? `Ticket put to sleep by <@${sleptBy}>. Staff can use \`/ticket reopen\` to restore access.`
          : `Ticket automatically put to sleep. No reply from <@${ticket.creatorId}> in ${btn?.autoSleepHours ?? 24} hours.`,
        allowedMentions: { parse: [] }
      })
      .catch(() => null);

    await this.logStatusChange(panel, ticket, 'Slept', 'open', 'sleep', sleptBy);
    await this.notifySubscribers(channel.guild, ticket, 'was put to sleep');
  }

  public async reopenTicket(
    ticket: WithId<TicketEntity>,
    channel: TextChannel,
    reopenedBy: string
  ) {
    const { panel, btn } = await this.getPanelAndType(ticket);

    await channel.permissionOverwrites
      .edit(ticket.creatorId, { SendMessages: true, ViewChannel: true })
      .catch(() => null);

    const openCat = btn?.openCategoryId
      ? (channel.guild.channels.cache.get(btn.openCategoryId) as CategoryChannel | undefined)
      : undefined;
    if (openCat) await channel.setParent(openCat, { lockPermissions: false }).catch(() => null);

    if (ticket.claimedBy) {
      await this.removeClaimerAccess(channel, ticket);
      await this.restoreStaffAccess(channel, btn);
    }

    const autoSleepHours = btn?.autoSleepHours;
    await this.tickets.updateOne(
      { _id: ticket._id },
      {
        $set: {
          status: 'open',
          updatedAt: new Date(),
          ...(autoSleepHours
            ? { autoSleepAt: new Date(Date.now() + autoSleepHours * 60 * 60 * 1000) }
            : {})
        },
        $unset: { claimedBy: '', ...(autoSleepHours ? {} : { autoSleepAt: '' }) }
      }
    );
    if (autoSleepHours) {
      await this.setAutoSleepCache(ticket.channelId, ticket.creatorId, autoSleepHours);
    }

    await channel
      .send({ content: `Ticket reopened by <@${reopenedBy}>.`, allowedMentions: { parse: [] } })
      .catch(() => null);
    await this.logStatusChange(panel, ticket, 'Reopened', 'sleep', 'open', reopenedBy);
    await this.notifySubscribers(channel.guild, ticket, 'was reopened');
  }

  /** Overrides for `channel` limited to what the bot has there. Discord refuses the rest. */
  public grantable(channel: GuildChannel, permissions: PermissionsString[]) {
    const has = channel.permissionsFor(this.client.user);
    const allowed = permissions.filter((permission) => has?.has(permission));
    return Object.fromEntries(allowed.map((p) => [p, true])) as PermissionOverwriteOptions;
  }

  /** A claimer who opened the ticket keeps their creator access, minus the staff permissions. */
  public async removeClaimerAccess(channel: TextChannel, ticket: TicketEntity) {
    if (!ticket.claimedBy) return;
    if (ticket.claimedBy === ticket.creatorId) {
      await channel.permissionOverwrites
        .edit(ticket.creatorId, { ManageChannels: null, ManageMessages: null })
        .catch(() => null);
    } else {
      await channel.permissionOverwrites.delete(ticket.claimedBy).catch(() => null);
    }
  }

  public async restoreStaffAccess(
    channel: TextChannel,
    btn: { pingRoleIds?: string[]; viewOnlyRoleIds?: string[] } | undefined
  ) {
    for (const roleId of btn?.pingRoleIds ?? []) {
      await channel.permissionOverwrites
        .edit(roleId, this.grantable(channel, TICKET_STAFF_PERMISSIONS))
        .catch(() => null);
    }
    for (const roleId of btn?.viewOnlyRoleIds ?? []) {
      await channel.permissionOverwrites
        .edit(roleId, this.grantable(channel, TICKET_VIEWER_PERMISSIONS))
        .catch(() => null);
    }
  }

  /** Undoes the role changes the ticket type made when the ticket opened. */
  private async revertCreatorRoles(
    guild: Guild,
    ticket: TicketEntity,
    btn: { addRoleIds?: string[]; removeRoleIds?: string[] } | undefined
  ) {
    if (!btn?.addRoleIds?.length && !btn?.removeRoleIds?.length) return;
    const member = await guild.members.fetch(ticket.creatorId).catch(() => null);
    if (!member) return;

    for (const roleId of btn.addRoleIds ?? []) {
      await member.roles.remove(roleId).catch(() => null);
    }
    for (const roleId of btn.removeRoleIds ?? []) {
      await member.roles.add(roleId).catch(() => null);
    }
  }

  private async notifySubscribers(guild: Guild, ticket: TicketEntity, change: string) {
    const content = `Ticket #${this.ticketNumber(ticket)} in **${guild.name}** ${change}.`;
    for (const userId of ticket.notifyMeUserIds ?? []) {
      await this.client.users.send(userId, { content }).catch(() => null);
    }
  }

  public ticketNumber(ticket: TicketEntity) {
    return String(ticket.count).padStart(4, '0');
  }

  /** `byUserId` is null when the bot acted on its own. */
  public async logStatusChange(
    panel: TicketPanelEntity | null,
    ticket: TicketEntity,
    action: string,
    oldStatus: string | null,
    newStatus: string,
    byUserId: string | null
  ) {
    if (!panel?.logChannels.statusChange) return;

    const guild = this.client.guilds.cache.get(ticket.guildId);
    const logChannel = guild?.channels.cache.get(panel.logChannels.statusChange) as
      TextChannel | undefined;
    if (!logChannel) return;

    await logChannel
      .send({
        components: [
          new ContainerBuilder().addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                `## Ticket ${action}`,
                `**Ticket:** #${this.ticketNumber(ticket)} <#${ticket.channelId}>`,
                `**By:** ${byUserId ? `<@${byUserId}>` : 'ClashPerk'} | **Status:** ${oldStatus ? `${oldStatus} → ${newStatus}` : newStatus}`
              ].join('\n')
            )
          )
        ],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] }
      })
      .catch(() => null);
  }

  private async processSleepQueue() {
    const guildIds = [...this.client.guilds.cache.keys()];
    const tickets = await this.tickets
      .find({ guildId: { $in: guildIds }, status: 'open', autoSleepAt: { $lte: new Date() } })
      .toArray();

    for (const ticket of tickets) {
      const raw = await this.client.redis.connection.get(REDIS_KEY(ticket.channelId));

      if (raw) {
        // The creator replied, which pushed the Redis TTL out. Move autoSleepAt to match.
        const hours = Number(raw.split(':')[1]);
        const ttl = await this.client.redis.connection.ttl(REDIS_KEY(ticket.channelId));
        await this.tickets.updateOne(
          { _id: ticket._id },
          {
            $set: {
              autoSleepAt: new Date(Date.now() + (ttl > 0 ? ttl : hours * 60 * 60) * 1000),
              updatedAt: new Date()
            }
          }
        );
        continue;
      }

      const guild = this.client.guilds.cache.get(ticket.guildId);
      if (!guild?.available) continue;

      const channel = guild.channels.cache.get(ticket.channelId) as TextChannel | undefined;
      if (!channel) {
        await this.markChannelDeleted(ticket.channelId).catch(() => null);
        continue;
      }
      await this.sleepTicket(ticket, channel, null).catch(() => null);
    }
  }
}
