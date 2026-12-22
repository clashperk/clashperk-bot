import { REDDIT_LINK, X_LINK } from '@app/constants';
import { EmbedBuilder } from 'discord.js';
import { container } from 'tsyringe';
import { Client } from '../struct/client.js';
import { dashboardUrl } from '../util/helper.js';

export const welcomeEmbedMaker = () => {
  const client = container.resolve(Client);
  const embed = new EmbedBuilder()
    .setDescription(
      [
        '### Greetings!',
        `- Let's start with ${client.commands.SETUP_CLAN} command to link your clan or enable features.`,
        `- Then ${client.commands.LINK_CREATE} command to link your Clash of Clans account to your Discord.`,
        `- That's it! You are ready to use the bot!`,
        '',
        `- Join the [Support Discord](https://discord.clashperk.com) if you need any help or visit our [Website](${dashboardUrl()}) for a guide.`,
        `- Follow us on [X](${X_LINK}) and [Reddit](${REDDIT_LINK}) for updates and season recaps.`,
        `- If you like the bot, you can support us on [Patreon](https://www.patreon.com/clashperk)`,
        `- Read our [Privacy Policy](https://clashperk.com/privacy) and [Terms](https://clashperk.com/terms).`
      ].join('\n')
    )
    .setImage('https://i.imgur.com/jcWPjDf.png');

  return embed;
};
