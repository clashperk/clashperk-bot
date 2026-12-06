import { GiveawayEligibility, GiveawaysEntity } from '@app/entities';
import {
  AttachmentBuilder,
  DiscordAPIError,
  GuildTextBasedChannel,
  Message,
  MessageFlags,
  RESTJSONErrorCodes
} from 'discord.js';
import { api } from '../api/axios.js';
import {
  announcementPings,
  buildActiveGiveaway,
  buildCancelledGiveaway,
  buildEndedGiveaway,
  ATTACHED_BANNER,
  GIVEAWAY_BANNER_NAME,
  giveawayComponents,
  GiveawayView,
  isStoredBanner,
  NO_PINGS,
  viewFromDto,
  viewFromEntity,
  winnerAnnouncement
} from '../util/giveaways.js';
import { fetchRemoteImage, imageHost } from '../util/remote-image.js';
import { Client } from './client.js';

/** How long the live entry count may lag, so a busy giveaway doesn't hit Discord's rate limits. */
const REFRESH_DELAY = 5_000;

/** Posting failures that retrying can't fix, so the giveaway is cancelled instead. */
const UNPOSTABLE = new Set<number>([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MissingPermissions
]);

export class GiveawayManager {
  private readonly posting = new Set<string>();
  private readonly refreshes = new Map<string, NodeJS.Timeout>();

  public constructor(private readonly client: Client) {}

  /** Names of the chosen clans in the server's order. Empty when it's all clans or open. */
  public async clanNames(guildId: string, eligibility: GiveawayEligibility) {
    if (eligibility.mode === 'open' || eligibility.allGuildClans || !eligibility.clanTags?.length) {
      return [];
    }
    const chosen = new Set(eligibility.clanTags);
    const clans = await this.client.storage.find(guildId, { name: 1, tag: 1 });
    return clans.filter((clan) => chosen.has(clan.tag)).map((clan) => clan.name);
  }

  /** Posts a giveaway that has no message yet, whether it came from Discord or the dashboard. */
  public async post(giveaway: GiveawaysEntity) {
    const giveawayId = giveaway._id.toHexString();
    if (giveaway.messageId || this.posting.has(giveawayId)) return;
    this.posting.add(giveawayId);

    const ref = { guildId: giveaway.guild, giveawayId };
    try {
      // A banner also needs Attach Files, but it's optional.
      const channel = this.client.postableChannel(giveaway.channelId);
      if (!channel) return await this.cancelUnpostable(ref, 'no channel or permission');

      const view = viewFromEntity(
        giveaway,
        await this.clanNames(giveaway.guild, giveaway.eligibility)
      );
      const message = await this.send(channel, view);
      await api.giveaways.updateGiveaway(ref, { messageId: message.id });
    } catch (error) {
      if (error instanceof DiscordAPIError && UNPOSTABLE.has(Number(error.code))) {
        return await this.cancelUnpostable(ref, error.message);
      }
      // Anything else is retried by the scheduler's sweep while the message id is still unset.
      this.client.logger.error(error, { label: 'GIVEAWAY' });
    } finally {
      this.posting.delete(giveawayId);
    }
  }

  private async send(channel: GuildTextBasedChannel, view: GiveawayView) {
    const pings = announcementPings(view.announcement);
    if (isStoredBanner(view.imageUrl) || !view.imageUrl) {
      return channel.send({
        components: giveawayComponents(view, buildActiveGiveaway(view)),
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: pings
      });
    }
    // A link from before the API kept its own copy: attach the file instead.
    const banner = await fetchRemoteImage(view.imageUrl);
    if (!banner.ok) {
      this.client.logger.warn(
        `Giveaway ${view.id} banner skipped: ${banner.reason} (${imageHost(view.imageUrl)})`,
        { label: 'GIVEAWAY' }
      );
    }
    if (banner.ok) {
      const posted = await channel
        .send({
          components: giveawayComponents(
            view,
            buildActiveGiveaway({ ...view, imageUrl: ATTACHED_BANNER })
          ),
          files: [new AttachmentBuilder(banner.image.data, { name: GIVEAWAY_BANNER_NAME })],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: pings
        })
        .catch(() => null);
      // A broken link, a non-image or a file too big: post without the banner rather than not at all.
      if (posted) return posted;
    }
    return channel.send({
      components: giveawayComponents(view, buildActiveGiveaway({ ...view, imageUrl: null })),
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: pings
    });
  }

  private async cancelUnpostable(ref: { guildId: string; giveawayId: string }, reason: string) {
    await api.giveaways.cancelGiveaway(ref).catch(() => null);
    this.client.logger.warn(`Giveaway ${ref.giveawayId} cancelled, can't post: ${reason}`, {
      label: 'GIVEAWAY'
    });
  }

  /** Re-renders the posted message from the API, at most once per `REFRESH_DELAY`. */
  public scheduleRefresh(guildId: string, giveawayId: string) {
    if (this.refreshes.has(giveawayId)) return;
    const timeout = setTimeout(() => {
      this.refreshes.delete(giveawayId);
      this.refreshActive(guildId, giveawayId).catch((error) =>
        this.client.logger.error(error, { label: 'GIVEAWAY' })
      );
    }, REFRESH_DELAY);
    this.refreshes.set(giveawayId, timeout.unref());
  }

  private async refreshActive(guildId: string, giveawayId: string) {
    const { data: giveaway } = await api.giveaways.getGiveaway({ guildId, giveawayId });
    if (giveaway.status !== 'active' || !giveaway.messageId) return;
    const message = await this.fetchMessage(giveaway.channelId, giveaway.messageId);
    if (!message) return;

    const base = viewFromDto(giveaway);
    const view = { ...base, clanNames: await this.clanNames(guildId, base.eligibility) };
    // A stored banner shows by link. An older message keeps its attached file until it's replaced.
    const attached = message.attachments.some((file) => file.name === GIVEAWAY_BANNER_NAME);
    const keepsFile = attached && !!view.imageUrl && !isStoredBanner(view.imageUrl);
    await message.edit({
      components: giveawayComponents(
        view,
        buildActiveGiveaway({
          ...view,
          imageUrl: keepsFile
            ? ATTACHED_BANNER
            : isStoredBanner(view.imageUrl)
              ? view.imageUrl
              : null
        })
      ),
      ...(keepsFile ? {} : { attachments: [] }),
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: NO_PINGS
    });
  }

  private async fetchMessage(channelId: string, messageId: string | null): Promise<Message | null> {
    if (!messageId) return null;
    const channel = this.client.channels.cache.get(channelId);
    if (!channel?.isTextBased() || channel.isDMBased()) return null;
    return channel.messages.fetch(messageId).catch(() => null);
  }

  /** Edits the posted message to its ended state and announces the winners. Runs again on a reroll. */
  public async renderEnded(giveaway: GiveawaysEntity) {
    const channel = this.client.channels.cache.get(giveaway.channelId);
    if (!channel?.isTextBased() || channel.isDMBased()) return;

    const message = await this.fetchMessage(giveaway.channelId, giveaway.messageId);
    const view = finishedView(giveaway);
    await message
      ?.edit({
        components: giveawayComponents(view, buildEndedGiveaway(view, giveaway.winners)),
        attachments: [],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: NO_PINGS
      })
      .catch(() => null);

    const text = winnerAnnouncement(giveaway.prize, giveaway.winners);
    if (text) {
      await channel
        .send({ content: text, allowedMentions: { users: giveaway.winners } })
        .catch(() => null);
    }
  }

  public async renderCancelled(giveaway: GiveawaysEntity) {
    const message = await this.fetchMessage(giveaway.channelId, giveaway.messageId);
    const view = finishedView(giveaway);
    await message
      ?.edit({
        components: giveawayComponents(view, buildCancelledGiveaway(view)),
        attachments: [],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: NO_PINGS
      })
      .catch(() => null);
  }
}

/** The edit drops attachments, so only a banner kept by link stays. */
function finishedView(giveaway: GiveawaysEntity): GiveawayView {
  const view = viewFromEntity(giveaway);
  return { ...view, imageUrl: isStoredBanner(view.imageUrl) ? view.imageUrl : null };
}
