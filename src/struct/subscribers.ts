import { Collections, COLOR_CODES, FeatureFlags, Settings } from '@app/constants';
import { PatreonMembersEntity } from '@app/entities';
import { captureException } from '@sentry/node';
import { EmbedBuilder, Guild, Interaction, WebhookClient } from 'discord.js';
import { Collection, WithId } from 'mongodb';
import { createHash } from 'node:crypto';
import { deleteFromR2, r2KeyFromUrl, uploadToR2 } from '../util/r2.js';
import { fetchRemoteImage, toDataUri } from '../util/remote-image.js';
import { Util } from '../util/toolkit.js';
import { timeoutSignal } from './clash-client.js';
import { Client } from './client.js';

export const rewards = {
  bronze: '3705318',
  silver: '4742718',
  /** @deprecated */
  gold_deprecated: '21789215',
  gold: '5352215'
};
const rewardRanks = Object.values(rewards);

export enum CustomScopes {
  CUSTOM_BOT = 'discounted_custom_bot'
}

export enum CustomTiers {
  GIFTED = 'gifted',
  SPONSORED = 'sponsored',
  SPONSORED_CUSTOM_BOT = 'sponsored_custom_bot',
  LIFETIME = 'lifetime',
  LIFETIME_CUSTOM_BOT = 'lifetime_custom_bot'
}

export const customTierLimits = {
  [CustomTiers.GIFTED]: 3,
  [CustomTiers.SPONSORED]: 3,
  [CustomTiers.SPONSORED_CUSTOM_BOT]: 5,
  [CustomTiers.LIFETIME]: 10,
  [CustomTiers.LIFETIME_CUSTOM_BOT]: 10
} as const;

export const guildLimits: Record<string, number> = {
  [rewards.bronze]: 1,
  [rewards.silver]: 5,
  [rewards.gold]: 10,
  [rewards.gold_deprecated]: 5,
  ...customTierLimits
};

/** The `status` of a subscription granted from the admin panel for a payment made elsewhere. */
export const MANUAL_STATUS = 'manual';

/** Gold members who subscribed from this date get Profile Customization only, not a custom bot. */
const CUSTOM_BOT_GOLD_CUTOFF = new Date('2026-12-01T00:00:00Z');

const customBotTiers: string[] = [
  CustomTiers.LIFETIME_CUSTOM_BOT,
  CustomTiers.SPONSORED_CUSTOM_BOT,
  CustomScopes.CUSTOM_BOT
];

const profileCustomizationTiers: string[] = [...customBotTiers, CustomTiers.LIFETIME];

type PatronPlan = Pick<PatreonMembersEntity, 'rewardId' | 'note' | 'createdAt'>;

const isGold = (patron: PatronPlan) =>
  [rewards.gold, rewards.gold_deprecated].includes(patron.rewardId);

// Old records may have no `createdAt`. They subscribed before the cutoff.
const subscribedBeforeCutoff = (patron: PatronPlan) =>
  !patron.createdAt || patron.createdAt < CUSTOM_BOT_GOLD_CUTOFF;

// Patreon members carry a special tier in `note`. Manual grants keep it in `rewardId`.
const hasTier = (patron: PatronPlan, tiers: string[]) =>
  tiers.includes(patron.note) || tiers.includes(patron.rewardId);

/** Can deploy their own bot with a token. */
export const hasCustomBotAccess = (patron: PatronPlan) =>
  (isGold(patron) && subscribedBeforeCutoff(patron)) || hasTier(patron, customBotTiers);

/** Can change ClashPerk's avatar, nickname, banner and bio in their servers. */
export const hasProfileCustomizationAccess = (patron: PatronPlan) =>
  isGold(patron) || hasTier(patron, profileCustomizationTiers);

/** The special tier `/config` shows. A manual grant's note is its payment, so its tier is its plan. */
const tierOf = (patron: PatreonMembersEntity) => {
  if (patron.status !== MANUAL_STATUS) return patron.note;
  return (Object.values(CustomTiers) as string[]).includes(patron.rewardId) ? patron.rewardId : '';
};

const isGrantLive = (patron: PatreonMembersEntity) =>
  !patron.expiresAt || patron.expiresAt.getTime() > Date.now();

export class Subscribers {
  private readonly collection: Collection<PatreonMembersEntity>;
  private readonly patrons = new Map<string, { note: string }>();

  public constructor(private readonly client: Client) {
    this.collection = this.client.db.collection(Collections.PATREON_MEMBERS);
    this.client.changeStreams.on<WithId<PatreonMembersEntity>>(
      Collections.PATREON_MEMBERS,
      async (change) => {
        if (change.operationType !== 'update' && change.operationType !== 'insert') return;
        await this.refresh();

        const patron = change.fullDocument;
        if (patron?.status !== MANUAL_STATUS || !this.ownsSideEffects()) return;
        await this.syncManualGrant(patron, {
          created: change.operationType === 'insert',
          changed:
            change.operationType === 'update'
              ? Object.keys(change.updateDescription.updatedFields ?? {})
              : []
        });
      }
    );
  }

  public async init() {
    await this.refresh();
    await this.autoSyncSubscription(true);
    setInterval(() => this.autoSyncSubscription(false), 10 * 60 * 1000).unref();
  }

  public has(interaction: Interaction<'cached'> | string): boolean {
    if (typeof interaction === 'string') return this.patrons.has(interaction);
    return this.patrons.has(interaction.guildId);
  }

  public get(interaction: Interaction<'cached'> | string) {
    if (typeof interaction === 'string') return this.patrons.get(interaction);
    return this.patrons.get(interaction.guildId);
  }

  public async findOne(userId: string) {
    return this.collection.findOne({ userId, active: true });
  }

  public async attachCustomBot(patronId: string, applicationId: string) {
    return this.collection.updateOne({ id: patronId }, { $set: { applicationId } });
  }

  public async detachCustomBot(patronId: string) {
    return this.collection.updateOne({ id: patronId }, { $unset: { applicationId: true } });
  }

  public async getMemberByGuildId(guildId: string) {
    return this.collection.findOne({
      active: true,
      applicationId: { $exists: true },
      guilds: { $elemMatch: { id: guildId } }
    });
  }

  public async refresh() {
    const patrons = await this.collection.find({ active: true }).toArray();
    this.patrons.clear(); // clear old user_id and guild_id

    for (const data of patrons) {
      const note = tierOf(data);
      if (data.userId) this.patrons.set(data.userId, { note });

      for (const guild of data.guilds) {
        this.patrons.set(guild.id, { note });

        const guildLimit = this.client.settings.get(guild.id, Settings.CLAN_LIMIT, 2);
        if (guildLimit !== guild.limit && this.client.guilds.cache.has(guild.id)) {
          await this.client.settings.set(guild.id, Settings.CLAN_LIMIT, guild.limit);
        }
      }
    }
  }

  private ownsSideEffects() {
    return !this.client.isCustom() && this.client.cluster.id === 0;
  }

  public async autoSyncSubscription(debug = false) {
    if (!this.ownsSideEffects()) return null;

    for (const grant of await this.collection.find({ status: MANUAL_STATUS }).toArray()) {
      await this.syncManualGrant(grant, { created: false, changed: [] });
    }

    const res = await this.fetchAPI();
    if (!res) return null;
    if (debug) this.client.logger.info(`Patreon Handler Initialized.`, { label: 'PATREON' });

    if (!this.client.isFeatureEnabled(FeatureFlags.AUTO_SYNC_PATREON, 'global')) {
      this.client.logger.info('Sync is disabled', { label: 'PATREON' });
      return;
    }

    const patrons = await this.collection.find({ status: { $ne: MANUAL_STATUS } }).toArray();
    for (const patron of patrons) {
      if (['00000000'].includes(patron.id)) continue;

      const pledge =
        res.data.find((entry) => entry.relationships.user.data.id === patron.id) ?? null;
      await this.resyncPatron(patron, pledge);
    }
  }

  public async resyncPatron(patron: WithId<PatreonMembersEntity>, pledge: PatreonMember | null) {
    const isLifetime = !!(pledge && Object.values(CustomTiers).includes(pledge.attributes.note));
    const isGifted = !!(pledge && pledge.attributes.is_gifted);
    const patronStatus = pledge
      ? (pledge.attributes.patron_status ?? 'unknown_status')
      : 'account_deleted';

    if (
      pledge &&
      !(
        pledge.attributes.campaign_lifetime_support_cents === patron.lifetimeSupport &&
        pledge.attributes.currently_entitled_amount_cents === patron.entitledAmount &&
        new Date(pledge.attributes.last_charge_date).getTime() ===
          patron.lastChargeDate.getTime() &&
        isGifted === patron.isGifted &&
        isLifetime === patron.isLifetime &&
        patron.note === pledge.attributes.note &&
        // Patreon omits the email for some patrons, and the driver stores that undefined as null.
        (patron.email ?? null) === (pledge.attributes.email ?? null) &&
        patronStatus === patron.status
      )
    ) {
      await this.collection.updateOne(
        { _id: patron._id },
        {
          $set: {
            lastChargeDate: new Date(pledge.attributes.last_charge_date),
            entitledAmount: pledge.attributes.currently_entitled_amount_cents,
            lifetimeSupport: pledge.attributes.campaign_lifetime_support_cents,
            isGifted,
            isLifetime,
            email: pledge.attributes.email,
            note: pledge.attributes.note,
            status: patronStatus
          }
        }
      );
      this.client.logger.info(
        `Patreon Data Synced ${patron.username} (${patron.userId}/${patron.id})`,
        {
          label: 'PATREON'
        }
      );
    }

    if (!pledge && patron.status !== 'account_deleted') {
      await this.collection.updateOne({ _id: patron._id }, { $set: { status: patronStatus } });
      this.client.logger.info(
        `Patreon Data Synced (deleted) ${patron.username} (${patron.userId}/${patron.id})`,
        {
          label: 'PATREON'
        }
      );
      await this.sendWebhook(patron, {
        label: 'Patreon Account Deleted',
        color: COLOR_CODES.RED,
        status: patronStatus
      });
    }

    const rewardId = this.resolveRewardId(pledge);

    // Downgrade Subscription
    if (pledge && rewardId && patron.rewardId !== rewardId && guildLimits[rewardId]) {
      await this.collection.updateOne({ _id: patron._id }, { $set: { rewardId } });

      if (pledge.attributes.patron_status === 'active_patron') {
        for (const guild of (patron.guilds ?? []).slice(0, guildLimits[rewardId]))
          await this.restoreGuild(guild.id);
        for (const guild of (patron.guilds ?? []).slice(guildLimits[rewardId]))
          await this.deleteGuild(guild.id, patron.id);

        await this.revokeCustomization({ ...patron, rewardId });

        this.client.logger.info(
          `Subscription Updated ${patron.username} (${patron.userId}/${patron.id})`,
          {
            label: 'PATRON'
          }
        );
        await this.sendWebhook(patron, {
          label: 'Subscription Updated',
          color: COLOR_CODES.YELLOW,
          status: patronStatus
        });
      }
    }

    const isActive = pledge?.attributes.patron_status === 'active_patron' || isGifted || isLifetime;

    // Resume Subscription
    if (!patron.active && isActive) {
      await this.collection.updateOne(
        { id: patron.id },
        { $set: { declined: false, active: true, cancelled: false } }
      );

      await this.resume(patron);

      this.client.logger.info(
        `Subscription Resumed ${patron.username} (${patron.userId}/${patron.id})`,
        {
          label: 'PATRON'
        }
      );

      await this.sendWebhook(patron, {
        label: 'Subscription Resumed',
        color: COLOR_CODES.GREEN,
        status: patronStatus
      });
    }

    const isFormer = pledge?.attributes.patron_status === 'former_patron' && !isActive;
    const isDeclined = pledge?.attributes.patron_status === 'declined_patron' && !isActive;
    const isUnknown = !pledge?.attributes.patron_status && !isActive;

    const canceled =
      (patron.active && isFormer) ||
      (patron.active && isUnknown) ||
      (patron.active &&
        isDeclined &&
        this.gracePeriodExpired(new Date(pledge.attributes.last_charge_date))) ||
      (patron.active && !pledge && patron.id !== '00000000');

    // Cancel Subscription
    if (canceled) {
      await this.collection.updateOne(
        { id: patron.id },
        { $set: { active: false, cancelled: isFormer, declined: isDeclined, status: patronStatus } }
      );

      await this.suspend(patron);

      this.client.logger.info(
        `Subscription Canceled ${patron.username} (${patron.userId}/${patron.id})`,
        {
          label: 'PATRON'
        }
      );

      await this.sendWebhook(patron, {
        label: 'Subscription Canceled',
        color: COLOR_CODES.RED,
        status: patronStatus
      });

      // const user = await this.client.users.fetch(patron.userId);
      // if (embed) await user.send({ embeds: [embed] });
    }
  }

  /**
   * Applies a manual grant's current state: the bot owns `active` and flips it from `expiresAt`.
   * `changed` lists the fields an update set, to act on servers or plan the admin changed.
   */
  public async syncManualGrant(
    grant: WithId<PatreonMembersEntity>,
    { created, changed }: { created: boolean; changed: string[] }
  ) {
    const live = isGrantLive(grant);

    if (grant.active !== live) {
      await this.collection.updateOne({ _id: grant._id }, { $set: { active: live } });
      if (live) await this.resume(grant);
      else await this.suspend(grant);

      const label = live ? 'Manual Grant Resumed' : 'Manual Grant Ended';
      this.client.logger.info(`${label} ${grant.username} (${grant.userId}/${grant.id})`, {
        label: 'PATRON'
      });
      await this.sendWebhook(grant, {
        label,
        color: live ? COLOR_CODES.GREEN : COLOR_CODES.RED,
        status: grant.status
      });
      return;
    }
    if (!live) return;

    if (created || changed.some((field) => field.startsWith('guilds'))) {
      for (const guild of grant.guilds ?? []) await this.restoreGuild(guild.id);
    }
    if (changed.includes('rewardId')) await this.revokeCustomization(grant);

    const audited = ['rewardId', 'expiresAt', 'lifetimeSupport', 'note'];
    if (created || changed.some((field) => audited.includes(field))) {
      await this.sendWebhook(grant, {
        label: created ? 'Manual Grant Created' : 'Manual Grant Updated',
        color: created ? COLOR_CODES.PURPLE : COLOR_CODES.YELLOW,
        status: grant.status
      });
    }
  }

  private async resume(patron: PatreonMembersEntity) {
    for (const guild of patron.guilds ?? []) await this.restoreGuild(guild.id);
    if (patron.applicationId) {
      await this.client.customBotManager.resumeService(patron.applicationId);
    }

    for (const [guildId, profile] of Object.entries(patron.customBots ?? {})) {
      const guild = this.client.guilds.cache.get(guildId);
      if (guild) {
        await this.setBotProfile(guild, patron, {
          nick: profile.nickname,
          avatar: profile.avatarUrl,
          banner: profile.banner,
          bio: profile.bio
        });
      }
    }
  }

  private async suspend(patron: PatreonMembersEntity) {
    for (const guild of patron.guilds ?? []) await this.deleteGuild(guild.id, patron.id);
    await this.suspendCustomBot(patron);
  }

  private async suspendCustomBot(patron: PatreonMembersEntity) {
    await this.suspendCustomBotService(patron);
    await this.unsetBotProfiles(patron);
  }

  /** After a plan change, takes away the customization the new plan doesn't include. */
  private async revokeCustomization(patron: PatreonMembersEntity) {
    if (!hasCustomBotAccess(patron)) await this.suspendCustomBotService(patron);
    if (!hasProfileCustomizationAccess(patron)) await this.unsetBotProfiles(patron);
  }

  private async suspendCustomBotService(patron: PatreonMembersEntity) {
    if (patron.applicationId) {
      await this.client.customBotManager.suspendService(patron.applicationId);
    }
  }

  private async unsetBotProfiles(patron: PatreonMembersEntity) {
    for (const [guildId, profile] of Object.entries(patron.customBots ?? {})) {
      if (profile.active) {
        const guild = this.client.guilds.cache.get(guildId);
        if (guild) await this.unsetBotProfile(guild, patron);
      }
    }
  }

  private gracePeriodExpired(date: Date) {
    return Date.now() - date.getTime() >= 3 * 24 * 60 * 60 * 1000;
  }

  public resolveRewardId(pledge?: PatreonMember | null) {
    const rewardId =
      (pledge?.relationships.currently_entitled_tiers.data ?? [])
        .map((tier) => tier.id)
        .filter((id) => rewardRanks.includes(id))
        .sort((a, b) => rewardRanks.indexOf(b) - rewardRanks.indexOf(a))[0] ||
      pledge?.relationships.currently_entitled_tiers.data[0]?.id;

    return rewardId;
  }

  private async restoreGuild(guildId: string) {
    await this.client.db
      .collection(Collections.CLAN_STORES)
      .updateMany({ guild: guildId }, { $set: { active: true, patron: true } });

    const clans = await this.client.db
      .collection(Collections.CLAN_STORES)
      .find({ guild: guildId })
      .toArray();
    for (const data of clans) {
      try {
        await this.client.cluster.broadcastEval(
          (client, data) => {
            if (client.guilds.cache.has(data.guild)) {
              // @ts-expect-error it exists
              client.enqueuer.add(data._id.toString(), { tag: data.tag, guild: data.guild, op: 0 });
            }
          },
          { context: data }
        );
      } catch {
        if (this.client.guilds.cache.has(data.guild)) {
          await this.client.enqueuer.add({ tag: data.tag, guild: data.guild });
        }
      }
    }
  }

  public async deleteGuild(guildId: string, patronId: string) {
    const otherSubscription = await this.collection.findOne({
      'active': true,
      'id': { $ne: patronId },
      'guilds.id': guildId
    });
    if (otherSubscription) return;

    await this.client.settings.delete(guildId, Settings.CLAN_LIMIT);
    await this.client.db
      .collection(Collections.CLAN_STORES)
      .updateMany({ guild: guildId }, { $set: { patron: false } });

    const clans = await this.client.db
      .collection(Collections.CLAN_STORES)
      .find({ guild: guildId })
      .skip(2)
      .toArray();
    for (const data of clans) {
      await this.client.db
        .collection(Collections.CLAN_STORES)
        .updateOne({ _id: data._id }, { $set: { active: false } });
      await this.client.enqueuer.delete({ tag: data.tag, guild: guildId });
    }
  }

  public async setBotProfile(
    guild: Guild,
    patron: PatreonMembersEntity,
    editData: { nick: string; avatar: string; banner?: string | null; bio?: string | null }
  ) {
    if (this.client.isCustom()) return null;
    try {
      const [avatar, banner] = await Promise.all([
        this.profileImage(guild.id, 'avatar', editData.avatar),
        this.profileImage(guild.id, 'banner', editData.banner)
      ]);
      const member = await guild.members.editMe({
        nick: editData.nick,
        bio: editData.bio,
        avatar: avatar.image,
        banner: banner.image,
        reason: 'Custom Profile Enabled'
      });

      await this.collection.updateOne(
        { id: patron.id },
        {
          $set: {
            [`customBots.${guild.id}`]: {
              active: true,
              nickname: editData.nick,
              avatarUrl: avatar.savedUrl ?? editData.avatar,
              bio: editData.bio || null,
              banner: banner.savedUrl || null
            }
          }
        }
      );

      this.client.logger.info(
        `Bot profile set for ${patron.username} (${patron.userId}/${patron.id}) in guild ${guild.name} (${guild.id})`,
        { label: 'CustomBot' }
      );
      await this.sendWebhook(patron, {
        label: 'Bot Profile Set',
        color: COLOR_CODES.GREEN,
        status: patron.status,
        extra: [`**Avatar URL:** ${avatar.savedUrl ?? editData.avatar}`]
      });

      return member;
    } catch (e) {
      captureException(e);
      this.client.logger.error(
        `Failed to set bot profile for ${patron.username} (${patron.userId}/${patron.id}) in guild ${guild.name} (${guild.id})`,
        { label: 'CustomBot' }
      );
      return null;
    }
  }

  /** The image for Discord and the link to save. Upload links expire in weeks, so the saved one is an R2 copy. */
  private async profileImage(guildId: string, kind: 'avatar' | 'banner', url?: string | null) {
    if (!url) return { image: url, savedUrl: url };

    const result = await fetchRemoteImage(url);
    if (!result.ok) {
      // Leaves the current image in place rather than failing the whole profile.
      this.client.logger.warn(`Bot ${kind} skipped in ${guildId}: ${result.reason}`, {
        label: 'CustomBot'
      });
      return { image: undefined, savedUrl: url };
    }

    let savedUrl: string | null = url;
    if (!r2KeyFromUrl(url)) {
      const { data, contentType } = result.image;
      const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
      const extension = contentType.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
      const key = `bot-profiles/${guildId}/${kind}-${hash}.${extension}`;
      savedUrl = await uploadToR2(key, data, contentType).catch((error) => {
        this.client.logger.warn(`Bot ${kind} copy failed in ${guildId}: ${error.message}`, {
          label: 'CustomBot'
        });
        return null;
      });
    }
    return { image: toDataUri(result.image), savedUrl: savedUrl ?? url };
  }

  public async unsetBotProfile(
    guild: Guild,
    patron: PatreonMembersEntity,
    options = { clear: false }
  ) {
    if (this.client.isCustom()) return null;

    if (!patron.customBots?.[guild.id]?.active) return;

    try {
      // We only unset the avatar, bio and banner because users can change the nickname themselves but not the avatar.
      await guild.members.editMe({
        avatar: null,
        banner: null,
        bio: null,
        reason: 'Custom Profile Disabled'
      });

      if (options.clear) {
        await this.collection.updateOne(
          { id: patron.id },
          { $unset: { [`customBots.${guild.id}`]: true } }
        );
        const profile = patron.customBots?.[guild.id];
        for (const key of [r2KeyFromUrl(profile?.avatarUrl), r2KeyFromUrl(profile?.banner)]) {
          if (key) await deleteFromR2(key).catch(() => null);
        }
      } else {
        await this.collection.updateOne(
          { id: patron.id },
          { $set: { [`customBots.${guild.id}.active`]: false } }
        );
      }

      this.client.logger.info(
        `Bot profile removed for ${patron.username} (${patron.userId}/${patron.id}) in guild ${guild.name} (${guild.id})`,
        { label: 'CustomBot' }
      );

      await this.sendWebhook(patron, {
        label: 'Bot Profile Removed',
        color: COLOR_CODES.YELLOW,
        status: patron.status
      });
    } catch (e) {
      captureException(e);
      this.client.logger.error(
        `Failed to remove bot profile for ${patron.username} (${patron.userId}/${patron.id}) in guild ${guild.name} (${guild.id})`,
        { label: 'CustomBot' }
      );
    }
  }

  public async updateGuildWebhooks(
    guild: Guild,
    applicationId: string,
    editData: { avatar: string | null; nick: string }
  ) {
    if (this.client.isCustom()) return null;

    const publicBotNames = ['ClashPerk', 'ClashPerk II', this.client.user.displayName];

    try {
      for (const [, webhook] of (await guild.fetchWebhooks()).filter(
        (webhook) => webhook.applicationId === applicationId
      )) {
        if (!publicBotNames.includes(webhook.name)) continue;

        await webhook.edit({ avatar: editData.avatar, name: editData.nick });
        await Util.delay(1000);
      }
    } catch (error) {
      captureException(error);
      this.client.logger.error(`${error.message}`, { label: 'CustomizeBot' });
    }
  }

  public async fetchAPI() {
    const query = new URLSearchParams({
      'page[size]': '1000',
      'fields[tier]': 'amount_cents,created_at',
      'include': 'user,currently_entitled_tiers',
      'fields[user]': 'social_connections,email,full_name,email,image_url',
      'fields[member]':
        'last_charge_status,last_charge_date,patron_status,email,pledge_relationship_start,currently_entitled_amount_cents,campaign_lifetime_support_cents,is_gifted,note'
    }).toString();

    try {
      const res = await fetch(
        `https://www.patreon.com/api/oauth2/v2/campaigns/2589569/members?${query}`,
        {
          headers: { authorization: `Bearer ${process.env.PATREON_API_KEY}` },
          signal: timeoutSignal(10_000, 'GET /campaigns/:id/members')
        }
      );
      const result = (await res.json()) as PatreonApiOutput;
      return result?.data ? result : null;
    } catch (error) {
      this.client.logger.error(`Failed to fetch Patreon API: ${error}`, { label: 'PATREON' });
      return null;
    }
  }

  public async sendWebhook(
    patron: PatreonMembersEntity,
    {
      status,
      label,
      color,
      extra
    }: { status: string; label: string; color: number; extra?: string[] }
  ) {
    try {
      const webhook = new WebhookClient({
        url: this.client.settings.get<string>('global', Settings.DEPLOYMENT_WEBHOOK_URL, null)
      });

      const embed = new EmbedBuilder()
        .setTitle(`${patron.username} (${patron.userId})`)
        .setColor(color)
        .setDescription(
          [
            `<@${patron.userId}>`,
            '',
            `**Patron**`,
            `${patron.name} (${patron.id})`,
            '',
            patron.status === MANUAL_STATUS
              ? `**Status:** manual, ${patron.expiresAt ? `ends <t:${Math.floor(patron.expiresAt.getTime() / 1000)}:F>` : 'lifetime'}`
              : `**Status:** [${status}](https://www.patreon.com/members?query=${encodeURIComponent(patron.email || patron.name)})`,
            `**Pledge:** $${(patron.entitledAmount / 100).toFixed(2)}`,
            `**Lifetime:** $${(patron.lifetimeSupport / 100).toFixed(2)}`,
            `**Last Charged:** ${patron.lastChargeDate?.toUTCString()}`,
            `**Is Gifted:** ${patron.isGifted}`,
            `**Is Lifetime:** ${patron.isLifetime}`,
            `**Bot ID:** ${patron.applicationId ?? 'N/A'}`,
            `**Custom Profiles:** ${
              Object.keys(patron.customBots ?? {}).length > 0
                ? Object.keys(patron.customBots ?? {})
                    .map((guildId) => `\n- ${guildId}`)
                    .join('')
                : 'N/A'
            }`,
            `**Note:** ${patron.note || 'N/A'}`,
            ...(extra ?? [])
          ].join('\n')
        )
        .setFooter({ text: label })
        .setTimestamp();

      await webhook.send({ embeds: [embed] });

      // const rest = new REST({ version: '10' }).setToken(process.env.MAIN_DISCORD_TOKEN!);
      // const dmChannel = await rest.post(Routes.userChannels(), {
      //   body: { recipient_id: patron.userId }
      // });
      // await rest.post(Routes.channelMessages((dmChannel as Record<string, string>).id), {
      //   body: { embeds: [embed.toJSON()] }
      // });

      return embed;
    } catch (error) {
      captureException(error);
      this.client.logger.error(error, { label: 'Subscriber' });
      return null;
    }
  }
}

export interface PatreonMember {
  attributes: {
    email: string;
    last_charge_date: string;
    currently_entitled_amount_cents: number;
    is_gifted: boolean;
    note: CustomTiers;
    campaign_lifetime_support_cents: number;
    pledge_relationship_start: string;
    patron_status: 'active_patron' | 'declined_patron' | 'former_patron' | 'account_deleted' | null;
    last_charge_status:
      'Paid' | 'Declined' | 'Deleted' | 'Pending' | 'Refunded' | 'Fraud' | 'Other' | null;
  };
  id: string;
  relationships: {
    currently_entitled_tiers: {
      data: {
        id: string;
        type: string;
      }[];
    };
    user: {
      data: {
        id: string;
        type: string;
      };
    };
  };
  type: string;
}

export interface PatreonUser {
  attributes: {
    full_name: string;
    image_url: string;
    social_connections?: {
      discord?: {
        user_id?: string;
      };
    };
    email: string;
  };
  id: string;
  type: string;
}

export interface PatreonApiOutput {
  data: PatreonMember[];
  included: PatreonUser[];
}
