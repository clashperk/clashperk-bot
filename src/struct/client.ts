import { FeatureFlags, Settings } from '@app/constants';
import { createClient as createClickHouseClient } from '@clickhouse/client';
import { ClusterClient, getInfo } from 'discord-hybrid-sharding';
import {
  BaseInteraction,
  Client as DiscordClient,
  DefaultRestOptions,
  GatewayIntentBits,
  GuildTextBasedChannel,
  Message,
  Options,
  PermissionsString,
  User
} from 'discord.js';
import { Db, MongoClient } from 'mongodb';
import { nanoid } from 'nanoid';
import { URL, fileURLToPath } from 'node:url';
import { PostHog } from 'posthog-node';
import { container } from 'tsyringe';
import { Enqueuer } from '../core/enqueuer.js';
import { RolesManager } from '../core/roles-manager.js';
import { CommandHandler, InhibitorHandler, ListenerHandler } from '../lib/handlers.js';
import { ClientUtil } from '../util/client.util.js';
import { i18n } from '../util/i18n.js';
import { Logger } from '../util/logger.js';
import { AnalyticsManager } from './analytics.js';
import { Autocomplete } from './autocomplete-client.js';
import { CapitalRaidScheduler } from './capital-raid-scheduler.js';
import { ChangeStreamHub } from './change-stream-hub.js';
import { ClanGamesScheduler } from './clan-games-scheduler.js';
import { ClanWarScheduler } from './clan-war-scheduler.js';
import { GiveawayManager } from './giveaway-manager.js';
import { GiveawayScheduler } from './giveaway-scheduler.js';
import { ClashClient } from './clash-client.js';
import { CommandsMap } from './commands-map.js';
import { CustomBotManager } from './custom-bot-manager.js';
import { MONGO_CLIENT_OPTIONS, mongoClient } from './database.js';
import { GuildEventsHandler } from './guild-events-handler.js';
import { RedisService } from './redis-service.js';
import { Resolver } from './resolver.js';
import { RosterManager } from './roster-manager.js';
import { SettingsProvider } from './settings-provider.js';
import { StatsHandler } from './stats-handler.js';
import { StorageHandler } from './storage-handler.js';
import { Subscribers } from './subscribers.js';
import { TicketHandler } from './ticket-handler.js';
import { startMetrics } from '../util/metrics.js';
import { diagnoseRequests } from '../util/rest-diagnostics.js';
import { userAgent } from '../util/user-agent.js';

export class Client extends DiscordClient<true> {
  public commandHandler = new CommandHandler(this, {
    directory: fileURLToPath(new URL('../commands', import.meta.url))
  });

  public listenerHandler = new ListenerHandler(this, {
    directory: fileURLToPath(new URL('../listeners', import.meta.url))
  });

  public inhibitorHandler = new InhibitorHandler(this, {
    directory: fileURLToPath(new URL('../inhibitors', import.meta.url))
  });

  public logger: Logger;
  public db!: Db;
  public globalDb!: Db;
  public changeStreams!: ChangeStreamHub;
  public util: ClientUtil;
  public settings!: SettingsProvider;
  public coc: ClashClient;
  public stats!: StatsHandler;
  public customBotManager!: CustomBotManager;
  public storage!: StorageHandler;
  public clanWarScheduler!: ClanWarScheduler;
  public capitalRaidScheduler!: CapitalRaidScheduler;
  public clanGamesScheduler!: ClanGamesScheduler;
  public giveawayScheduler!: GiveawayScheduler;
  public giveawayManager!: GiveawayManager;
  public i18n = i18n;
  public guildEvents!: GuildEventsHandler;
  public inMaintenance = Boolean(false);
  public redis = new RedisService(this);
  public analytics = new AnalyticsManager(this);

  public clickhouse = createClickHouseClient({
    url: process.env.CLICKHOUSE_HOST,
    username: process.env.CLICKHOUSE_USER,
    password: process.env.CLICKHOUSE_PASSWORD
  });

  public enqueuer!: Enqueuer;
  public subscribers!: Subscribers;
  public components = new Map<string, string[]>();
  public resolver!: Resolver;
  public ownerId: string;
  public rosterManager!: RosterManager;
  public autocomplete!: Autocomplete;
  public cacheOverLimitGuilds = new Set<string>();
  public rolesManager = new RolesManager(this);
  public commands!: CommandsMap;
  public tickets = new TicketHandler(this);
  public postHog: PostHog;

  public cluster: ClusterClient<this>;

  public constructor() {
    super({
      shardCount: getInfo().TOTAL_SHARDS,
      shards: getInfo().SHARD_LIST,
      rest: { makeRequest: diagnoseRequests(DefaultRestOptions.makeRequest) },

      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildWebhooks,
        GatewayIntentBits.GuildMessages,
        // Privileged: requesting it while the portal toggle is off fails the login.
        ...(process.env.MESSAGE_CONTENT_INTENT === 'true' ? [GatewayIntentBits.MessageContent] : [])
      ],
      makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        PresenceManager: 0,
        VoiceStateManager: 0,
        GuildBanManager: 0,
        GuildInviteManager: 0,
        GuildScheduledEventManager: 0,
        GuildStickerManager: 0,
        StageInstanceManager: 0,
        ReactionUserManager: 0,
        ReactionManager: 0,
        BaseGuildEmojiManager: 0,
        GuildEmojiManager: 0,
        ApplicationCommandManager: 0,
        ThreadMemberManager: 0,
        ApplicationEmojiManager: 0,
        EntitlementManager: 0,
        GuildForumThreadManager: 0,
        GuildTextThreadManager: 0,
        ThreadManager: 0,
        AutoModerationRuleManager: 0,
        DMMessageManager: 0,
        GuildMessageManager: 0,
        MessageManager: 0
      }),
      sweepers: {
        ...Options.DefaultSweeperSettings,
        messages: {
          interval: 5 * 60,
          lifetime: 10 * 60
        },
        guildMembers: {
          interval: 5 * 60,
          filter: () => (member) =>
            member.id !== this.user.id && !this.cacheOverLimitGuilds.has(member.guild.id)
        },
        users: {
          interval: 5 * 60,
          filter: () => (user) => user.id !== this.user.id
        }
      }
    });

    this.logger = new Logger(this);
    this.util = new ClientUtil(this);
    this.coc = new ClashClient(this);

    this.postHog = new PostHog(process.env.POSTHOG_API_KEY!, {
      host: 'https://us.i.posthog.com',
      personalApiKey: process.env.POSTHOG_PERSONAL_API_KEY!,
      disableGeoip: true
    });

    this.ownerId = process.env.OWNER!;
    this.cluster = new ClusterClient(this);
    container.register(Client, { useValue: this });
  }

  public get applicationId() {
    return this.user.id!;
  }

  public isFeatureEnabled(flag: FeatureFlags, distinctId: string | 'global') {
    return this.settings.isFeatureEnabled(flag, distinctId);
  }

  public isOwner(user: string | User) {
    const userId = this.users.resolveId(user);
    return userId === process.env.OWNER!;
  }

  public isCustom() {
    return !['635462521729581058', '526971716711350273', '1228022517667467367'].includes(
      this.user.id
    );
  }

  /**
   * Whether this bot acts on a server record made from Discord or the dashboard. A record made in
   * Discord names its bot. A dashboard one goes to the server's custom bot, or to ClashPerk.
   */
  public ownsServerRecord(guildId: string, applicationId?: string | null) {
    if (!this.guilds.cache.has(guildId)) return false;
    if (applicationId) return applicationId === this.user.id;
    return !(this.settings.hasCustomBot(guildId) && !this.isCustom());
  }

  /** A channel this bot can send messages in, with any `extra` permissions, or null. */
  public postableChannel(
    channelId: string,
    extra: PermissionsString[] = []
  ): GuildTextBasedChannel | null {
    const channel = this.channels.cache.get(channelId);
    if (!channel?.isTextBased() || channel.isDMBased()) return null;
    const needed: PermissionsString[] = [
      'ViewChannel',
      channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages',
      ...extra
    ];
    return channel.permissionsFor(this.user)?.has(needed) ? channel : null;
  }

  public isPrimary() {
    return this.user.id === '526971716711350273';
  }

  public embed(guildRef: Message | string | BaseInteraction | null) {
    const guildId = typeof guildRef === 'string' ? guildRef : guildRef ? guildRef.guild : null;
    if (!guildId) return null;

    return this.settings.get<number>(guildId, Settings.COLOR, null);
  }

  public uuid(...userIds: string[]) {
    const uniqueId = nanoid();
    this.components.set(uniqueId, userIds);
    return uniqueId;
  }

  private async enqueue() {
    this.enqueuer.init();
    this.subscribers.init();
    this.clanGamesScheduler.init();
    this.capitalRaidScheduler.init();
    this.clanWarScheduler.init();
    this.giveawayScheduler.init();
    this.tickets.watchPanelPosts();
    this.guildEvents.init();
    this.rosterManager.init();
  }

  public async init(token: string) {
    startMetrics(this);
    await this.commandHandler.register();
    await this.listenerHandler.register();
    await this.inhibitorHandler.register();

    const globalMongoClient = new MongoClient(
      process.env.GLOBAL_MONGODB_URL!,
      MONGO_CLIENT_OPTIONS
    );
    this.globalDb = globalMongoClient.db('global_tracking');

    await mongoClient
      .connect()
      .then(() => this.logger.info('Connected to MongoDB', { label: 'DATABASE' }));
    this.db = mongoClient.db(mongoClient.dbName);
    await this.redis.connect();
    this.changeStreams = new ChangeStreamHub(this.redis.changeEvents);

    this.settings = new SettingsProvider(this);
    await this.settings.init({ globalOnly: true });

    this.storage = new StorageHandler(this);
    this.enqueuer = new Enqueuer(this);
    this.stats = new StatsHandler(this);
    this.resolver = new Resolver(this);
    this.clanWarScheduler = new ClanWarScheduler(this);
    this.capitalRaidScheduler = new CapitalRaidScheduler(this);
    this.clanGamesScheduler = new ClanGamesScheduler(this);
    this.giveawayManager = new GiveawayManager(this);
    this.giveawayScheduler = new GiveawayScheduler(this);
    this.subscribers = new Subscribers(this);
    this.commands = new CommandsMap(this);
    this.guildEvents = new GuildEventsHandler(this);
    this.rosterManager = new RosterManager(this);
    this.autocomplete = new Autocomplete(this);
    this.customBotManager = new CustomBotManager();

    await this.coc.autoLogin();

    this.once('clientReady', async (client) => {
      // @ts-expect-error cluster typings
      client.cluster.triggerReady();
      this.coc.requestHandler.userAgent = userAgent(client.user.id);

      await this.analytics.flush();
      await this.settings.init({ globalOnly: false });
      await this.subscribers.refresh();

      this.tickets.init();

      if (process.env.NODE_ENV === 'production') {
        await this.enqueue();
      }
    });

    this.logger.info('Connecting to the Gateway', { label: 'DISCORD' });
    return this.login(token);
  }
}
