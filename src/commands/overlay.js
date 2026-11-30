/**
 * /overlay — control the stream overlay on the website (stream_overlay.php) from Discord. Staff only.
 *
 *   /overlay panel                      posts a control panel (buttons for every scene, countdown, announcement, transition) in this channel.
 *                                        The panel always shows what is on screen; pin it in a staff channel.
 *   /overlay scene <scene> [minutes]    switch scene (minutes = countdown on Starting soon / Be right back / Stream ending)
 *   /overlay announce <text> | announce-off | countdown <minutes> | transition | status
 *
 * Every action goes to the site (api_bridge.php → overlay_lib.php so_command), the same as the Kick chat commands and Stream Deck links.
 * The overlay picks it up within about 2 seconds.
 */
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
        ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { eph, isMod } = require('../utils');
const bridge = require('../bridge');

const SCENES = [['hunt', 'Bonus hunt'], ['chat', 'Big chat'], ['tournament', 'Tournament'], ['starting', 'Starting soon'], ['brb', 'Be right back'], ['ending', 'Stream ending']];
const FULL = new Set(['starting', 'brb', 'ending']);

/** One action on the site. Returns {ok, msg, state} or throws with a readable reason. */
async function send(user, payload) {
  if (!bridge.enabled()) throw new Error('The bot is not connected to the website (SITE_URL / BRIDGE_SECRET are not set).');
  const j = await bridge.api('POST', { action: 'overlay', by: user.id, by_name: user.username, ...payload });
  if (!j || j.ok === false && !j.state) throw new Error(j?.error || 'The website did not answer.');
  return j;
}

function panelEmbed(st) {
  const lines = [];
  if (st) {
    let scene = `**${st.scene_name}**`;
    if (FULL.has(st.scene) && st.countdown > Date.now() / 1000) scene += ` · countdown ends <t:${st.countdown}:R>`;
    lines.push(`**On screen:** ${scene}`);
    lines.push(`**Announcement:** ${st.announce?.on && st.announce?.text ? `"${st.announce.text}"` : 'off'}`);
    if (st.updated_at) lines.push(`-# Last change <t:${st.updated_at}:R>${st.updated_by ? ` by ${st.updated_by}` : ''}`);
  } else lines.push('Could not read the overlay right now. Press **Refresh**.');
  return new EmbedBuilder().setColor('#8126FF').setTitle('🎬 Stream overlay').setDescription(lines.join('\n'))
    .setFooter({ text: 'Changes show on stream within about 2 seconds · staff only' });
}

function panelRows(st) {
  const b = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
  const scene = ([key, label]) => b(`ov:scene:${key}`, label, st?.scene === key ? ButtonStyle.Success : ButtonStyle.Secondary);
  return [
    new ActionRowBuilder().addComponents(...SCENES.slice(0, 3).map(scene)),
    new ActionRowBuilder().addComponents(...SCENES.slice(3).map(scene)),
    new ActionRowBuilder().addComponents(
      b('ov:cd', '⏱ Countdown', ButtonStyle.Primary),
      b('ov:ann', '📣 Announce', ButtonStyle.Primary),
      b('ov:annoff', 'Announcement off', ButtonStyle.Secondary).setDisabled(!(st?.announce?.on)),
      b('ov:tx', '✨ Transition', ButtonStyle.Primary),
      b('ov:st', '↻', ButtonStyle.Secondary),
    ),
  ];
}
const panel = st => ({ embeds: [panelEmbed(st)], components: panelRows(st) });

/** Runs an action from a panel button or modal: updates the panel in place, or answers privately. */
async function act(interaction, payload) {
  if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can control the overlay.' }));
  const fromPanel = interaction.message && (interaction.isButton() || interaction.isFromMessage?.());
  try {
    if (fromPanel) await interaction.deferUpdate(); else await interaction.deferReply({ ephemeral: true });
    const j = await send(interaction.user, payload);
    if (fromPanel) {
      await interaction.editReply(panel(j.state));
      if (!j.ok) await interaction.followUp(eph({ content: `❌ ${j.msg}` }));
    } else await interaction.editReply({ content: `${j.ok ? '✅' : '❌'} ${j.msg}` });
  } catch (e) {
    const msg = { content: `❌ ${e.message}` };
    if (fromPanel) await interaction.followUp(eph(msg)); else await interaction.editReply(msg);
  }
}

const data = new SlashCommandBuilder()
  .setName('overlay')
  .setDescription('Control the stream overlay on the website')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addSubcommand(s => s.setName('panel').setDescription('Post the overlay control panel (buttons) in this channel'))
  .addSubcommand(s => s.setName('scene').setDescription('Switch the overlay scene')
    .addStringOption(o => o.setName('scene').setDescription('Which scene').setRequired(true).addChoices(...SCENES.map(([value, name]) => ({ name, value }))))
    .addIntegerOption(o => o.setName('minutes').setDescription('Countdown on Starting soon / Be right back / Stream ending').setMinValue(1).setMaxValue(600)))
  .addSubcommand(s => s.setName('announce').setDescription('Show an announcement on the overlay')
    .addStringOption(o => o.setName('text').setDescription('What it says (*word* = green)').setRequired(true).setMaxLength(90))
    .addStringOption(o => o.setName('color').setDescription('Colour').addChoices({ name: 'Green', value: 'green' }, { name: 'Gold', value: 'gold' }, { name: 'Red', value: 'red' }, { name: 'Purple', value: 'purple' })))
  .addSubcommand(s => s.setName('announce-off').setDescription('Hide the announcement'))
  .addSubcommand(s => s.setName('countdown').setDescription('Set the countdown on the full-screen scenes (0 = off)')
    .addIntegerOption(o => o.setName('minutes').setDescription('Minutes from now').setRequired(true).setMinValue(0).setMaxValue(600)))
  .addSubcommand(s => s.setName('transition').setDescription('Play the transition'))
  .addSubcommand(s => s.setName('status').setDescription('What is on the overlay right now'));

async function execute(interaction) {
  if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can control the overlay.' }));
  const sub = interaction.options.getSubcommand();
  if (sub === 'panel') {
    await interaction.deferReply({ ephemeral: true });
    let st = null;
    try { st = (await send(interaction.user, { do: 'status' })).state; } catch (e) { return interaction.editReply({ content: `❌ ${e.message}` }); }
    await interaction.channel.send(panel(st));
    return interaction.editReply({ content: '✅ Panel posted. Pin it so staff can find it.' });
  }
  const o = interaction.options;
  const payload = {
    scene: { do: 'scene', scene: o.getString('scene'), min: o.getInteger('minutes') ?? '' },
    announce: { do: 'announce', text: o.getString('text'), style: o.getString('color') ?? '' },
    'announce-off': { do: 'announce_off' },
    countdown: { do: 'countdown', min: o.getInteger('minutes') ?? 0 },
    transition: { do: 'tx' },
    status: { do: 'status' },
  }[sub];
  return act(interaction, payload);
}

const buttons = {
  async ov(interaction, [what, arg]) {
    if (what === 'scene') return act(interaction, { do: 'scene', scene: arg });
    if (what === 'tx') return act(interaction, { do: 'tx' });
    if (what === 'annoff') return act(interaction, { do: 'announce_off' });
    if (what === 'st') return act(interaction, { do: 'status' });
    if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can control the overlay.' }));
    if (what === 'cd') {
      return interaction.showModal(new ModalBuilder().setCustomId('ovm:cd').setTitle('Countdown').addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('min').setLabel('Minutes from now (0 = off)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(3).setPlaceholder('5'))));
    }
    if (what === 'ann') {
      return interaction.showModal(new ModalBuilder().setCustomId('ovm:ann').setTitle('Announcement').addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('text').setLabel('What it says (*word* = green)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(90).setPlaceholder('GIVEAWAY AT 100 VIEWERS · TYPE *!JOIN*')),
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('style').setLabel('Colour: green, gold, red or purple').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(6).setPlaceholder('green'))));
    }
  },
};

const modals = {
  async ovm(interaction, [what]) {
    if (what === 'cd') {
      const m = parseInt(interaction.fields.getTextInputValue('min'), 10);
      if (!Number.isFinite(m) || m < 0 || m > 600) return interaction.reply(eph({ content: '❌ Type a number of minutes from 0 to 600.' }));
      return act(interaction, { do: 'countdown', min: m });
    }
    if (what === 'ann') {
      const style = interaction.fields.getTextInputValue('style').trim().toLowerCase();
      return act(interaction, { do: 'announce', text: interaction.fields.getTextInputValue('text'), style: ['green', 'gold', 'red', 'purple'].includes(style) ? style : '' });
    }
  },
};

module.exports = { data, execute, buttons, modals };
