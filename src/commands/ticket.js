const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { db, getSettings } = require('../db');
const { eph, isMod, requireMod, logToGuild, truncate, ts } = require('../utils');
const { SITES, siteOf, siteLabel, siteTag, ETH_ADDRESS, WALLET_RULE, walletNotice, BAD_ADDRESS, siteButtons, payoutReminder } = require('../sites');

const P = PermissionFlagsBits;

const PICK_SITE = 'Press **Stake claim** below and fill in';
const WALLET_LINE = `\n\n💳 ${WALLET_RULE}`;

// claim: true      -> the "Stake claim" form button is available
// screenshot: true -> member is asked to upload a screenshot
const CATEGORIES = {
  giveaway: {
    label: 'Giveaway Claim', category: 'Giveaway Claims', emoji: '🎁', style: ButtonStyle.Success, channel: 'giveaway', claim: true,
    whatName: 'What they won', whatLabel: 'What did you win?', whatPh: 'e.g. Weekly giveaway', amountPh: 'e.g. $25 or 0.001 BTC',
    help: `Congrats on winning! ${PICK_SITE} what you won, the amount, your personal USDT (ETH) wallet and your Stake username.${WALLET_LINE}`,
  },
  milestone: {
    label: 'Milestones', category: 'Milestones', emoji: '🏆', style: ButtonStyle.Primary, channel: 'milestone', claim: true, screenshot: true,
    whatName: 'Milestone', whatLabel: 'Which milestone did you hit?', whatPh: 'e.g. $10,000 wagered', amountPh: 'Reward amount, e.g. $25',
    help: `${PICK_SITE} the milestone you hit, the reward amount, your personal USDT (ETH) wallet and your Stake username.\nThen **upload your screenshot in this chat** (or use \`/screenshot\`).${WALLET_LINE}`,
  },
  tech: {
    label: 'Technical Assistance', category: 'Technical Assistance', emoji: '🛠️', style: ButtonStyle.Secondary, channel: 'support', claim: false,
    help: 'Please describe:\n• What is going wrong\n• What you expected to happen\n• Screenshots or error messages, if any',
  },
  bonus: {
    label: 'Bonuses', category: 'Bonuses', emoji: '💰', style: ButtonStyle.Primary, channel: 'bonus', claim: true,
    whatName: 'Bonus', whatLabel: 'Which bonus is this for?', whatPh: 'e.g. Weekly reload bonus', amountPh: 'e.g. $25 or 0.001 BTC',
    help: `${PICK_SITE} which bonus it is, the amount, your personal USDT (ETH) wallet and your Stake username.${WALLET_LINE}`,
  },
};

/** The claim-form button(s), one per site, for a category. */
const claimButtons = cat => siteButtons(s => `tk:details:${cat}:${s}`, s => `${SITES[s].label} claim`).components;
const SCREENSHOT_CATEGORIES = Object.keys(CATEGORIES).filter(k => CATEGORIES[k].screenshot);

const data = new SlashCommandBuilder()
  .setName('ticket')
  .setDescription('Support tickets')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
  .addSubcommand(s => s.setName('panel').setDescription('Post the ticket panel (4 category buttons) in this channel')
    .addStringOption(o => o.setName('title').setDescription('Panel title').setMaxLength(100))
    .addStringOption(o => o.setName('description').setDescription('Panel text').setMaxLength(500)));

async function execute(interaction) {
  const row = new ActionRowBuilder().addComponents(Object.entries(CATEGORIES).map(([key, c]) =>
    new ButtonBuilder().setCustomId(`tk:open:${key}`).setLabel(c.label).setEmoji(c.emoji).setStyle(c.style)));
  const intro = interaction.options.getString('description')
    ?? 'Pick the option that fits your request and a private channel will open for you and our staff.';
  await interaction.channel.send({
    embeds: [new EmbedBuilder().setColor('#9146FF').setTitle(interaction.options.getString('title') ?? '🎫 Open a ticket')
      .setDescription(`${intro}\n\n${Object.values(CATEGORIES).map(c => `${c.emoji} **${c.label}**`).join('\n')}`)],
    components: [row],
  });
  return interaction.reply(eph({ content: '✅ Ticket panel posted.' }));
}

const ticketInfo = topic => {
  const [tag, userId, cat] = String(topic ?? '').split(':');
  return tag === 'ticket' ? { userId, cat } : null;
};

/** Every submitted claim form goes to the claims channel (/setup set claims_channel) and nowhere else. */
const cardDestination = guildId => getSettings(guildId).claims_channel || null;

// ---------- one Discord category per ticket type ----------

const normName = n => String(n ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
const pendingCategories = new Map();

/** Finds the server category for a ticket type (e.g. "Bonuses"), creating it (private) if it doesn't exist yet. */
async function ticketParent(guild, c, s) {
  const key = `${guild.id}:${c.category}`;
  if (pendingCategories.has(key)) return pendingCategories.get(key);
  const job = (async () => {
    const channels = await guild.channels.fetch();
    const want = normName(c.category);
    const found = channels.find(ch => ch?.type === ChannelType.GuildCategory && normName(ch.name) === want);
    if (found) return found;
    const overwrites = [
      { id: guild.id, deny: [P.ViewChannel] },
      { id: guild.client.user.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageChannels] },
    ];
    if (s.mod_role) overwrites.push({ id: s.mod_role, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageMessages] });
    return guild.channels.create({ name: c.category, type: ChannelType.GuildCategory, permissionOverwrites: overwrites });
  })();
  pendingCategories.set(key, job);
  try { return await job; } finally { pendingCategories.delete(key); }
}

// ---------- claim form ----------

/** The claim form. `stake_user` holds the member's Stake username. */
function claimModal(cat, claimId, site, v = {}) {
  const c = CATEGORIES[cat];
  const s = SITES[siteOf(site)];
  const f = (id, label, ph, max) => {
    const t = new TextInputBuilder().setCustomId(id).setLabel(label).setPlaceholder(ph)
      .setStyle(TextInputStyle.Short).setMaxLength(max).setRequired(true);
    if (v[id]) t.setValue(String(v[id]).slice(0, max));
    return new ActionRowBuilder().addComponents(t);
  };
  return new ModalBuilder().setCustomId(`tkclaim:${cat}:${claimId}:${siteOf(site)}`).setTitle(truncate(`${s.label} — ${c.label}`, 45))
    .addTextDisplayComponents(walletNotice())
    .addComponents(
      f('what', c.whatLabel, c.whatPh, 150),
      f('amount', 'How much?', c.amountPh, 60),
      f('address', 'Your PERSONAL USDT (ETH) wallet', `0x… your own wallet. NOT a Stake deposit address`, 60),
      f('stake_user', `${s.label} username`, `Your exact ${s.label} username`, 80),
    );
}

function claimEmbed(row) {
  const c = CATEGORIES[row.category];
  const paid = Boolean(row.paid);
  const dq = Boolean(row.disqualified);
  const fields = [
    { name: c.whatName, value: truncate(row.what, 1024) },
    { name: 'Site', value: siteTag(row.site), inline: true },
    { name: 'How much', value: truncate(row.amount, 1024), inline: true },
    { name: `${siteLabel(row.site)} username`, value: truncate(row.stake_user, 1024), inline: true },
    { name: 'Member', value: row.user_id && row.user_id !== '0' ? `<@${row.user_id}>` : '—', inline: true },
  ];
  if (row.channel_id !== row.card_channel_id && /^\d+$/.test(row.channel_id) && row.channel_id !== '0') fields.push({ name: 'Submitted in', value: `<#${row.channel_id}>`, inline: true });
  fields.push({ name: 'Personal USDT (ETH) wallet', value: `\`\`\`${String(row.address || '—').replace(/`/g, '')}\`\`\`` });
  if (c.screenshot) {
    fields.push({
      name: 'Screenshot',
      value: row.screenshot ? `📎 [View screenshot](${row.screenshot})` : `⏳ Not uploaded yet — the member can post it in <#${row.channel_id}> or use \`/screenshot\``,
    });
  }
  fields.push({
    name: 'Status',
    value: dq
      ? `🚫 **Disqualified** by <@${row.dq_by}> ${ts(row.dq_at, 'R')}${row.dq_reason ? `\nReason: ${truncate(row.dq_reason, 500)}` : ''}`
      : paid ? `✅ **Paid** by <@${row.paid_by}> ${ts(row.paid_at, 'R')}` : '⏳ Waiting for payment',
  });
  return new EmbedBuilder().setColor(dq ? '#E74C3C' : paid ? '#2ECC71' : '#F1C40F')
    .setTitle(`${c.emoji} ${siteLabel(row.site)} · ${c.label} — claim details`).addFields(fields)
    .setFooter({ text: `Rewards tracker entry #${row.reward_id}` });
}

/** Card buttons: Mark as paid · Edit details · Disqualify. All lock once the claim is paid or disqualified. */
const claimRow = (paid, dq = false) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('tk:paid').setLabel(paid ? 'Paid' : 'Mark as paid').setEmoji('✅')
    .setStyle(ButtonStyle.Success).setDisabled(paid || dq),
  new ButtonBuilder().setCustomId('tk:edit').setLabel('Edit details').setStyle(ButtonStyle.Secondary).setDisabled(paid || dq),
  new ButtonBuilder().setCustomId('tk:dq').setLabel(dq ? 'Disqualified' : 'Disqualify').setEmoji('🚫')
    .setStyle(ButtonStyle.Danger).setDisabled(paid || dq),
);

const claimNotes = (r) =>
  `Site: ${siteLabel(r.site)}\nPersonal USDT ETH wallet: ${r.address}\nDiscord: <@${r.user_id}>\nSubmitted in: <#${r.channel_id}>${r.screenshot ? `\nScreenshot: ${r.screenshot}` : ''}`;

/** Rewards tracker label: one per category AND site. */
const rewardLabel = (cat, site) => `${CATEGORIES[cat].label} · ${siteLabel(site)}`;

async function refreshCard(client, row) {
  try {
    const ch = await client.channels.fetch(row.card_channel_id);
    const msg = await ch.messages.fetch(row.message_id);
    await msg.edit({ embeds: [claimEmbed(row)], components: [claimRow(Boolean(row.paid), Boolean(row.disqualified))] });
  } catch { /* card was deleted */ }
}

/** Marks a claim (and its rewards-tracker entry) as paid, updates the card and tells the member where they submitted it. */
async function payClaim(client, claim, userId) {
  const now = Date.now();
  db.prepare('UPDATE claims SET paid = 1, paid_by = ?, paid_at = ? WHERE id = ?').run(userId, now, claim.id);
  db.prepare("UPDATE rewards SET status = 'Paid', updated_at = ? WHERE id = ?").run(now, claim.reward_id);
  const fresh = db.prepare('SELECT * FROM claims WHERE id = ?').get(claim.id);
  await refreshCard(client, fresh);

  let notified = false;
  let origin = null;
  // added by hand (website "register payout"): its "channel" is the staff claims channel, so tell the winner by DM instead
  const handAdded = !claim.channel_id || claim.channel_id === '0' || claim.channel_id === claim.card_channel_id;
  if (handAdded) {
    notified = await require('../payouts').dmPaid(client, claim.guild_id, claim.user_id, { amount: claim.amount, what: claim.what, site: claim.site });
  } else try {
    origin = await client.channels.fetch(claim.channel_id);
    const isTicket = String(origin.topic ?? '').startsWith('ticket:');
    await origin.send({
      content: `✅ <@${claim.user_id}> your payment of **${claim.amount}** has been sent. Thanks!${isTicket ? ' A mod can close this ticket now.' : ''}\n${payoutReminder(claim.site)}`,
      allowedMentions: { users: [claim.user_id] },
    });
    notified = true;
  } catch { /* channel deleted or no access */ }

  // Paid tickets are renamed to paid-<name> so staff can spot them (Discord limits renames to 2 per 10 min, so don't wait on it)
  if (origin && String(origin.topic ?? '').startsWith('ticket:') && !/^paid-/.test(origin.name)) {
    const rest = origin.name.replace(/^[a-z]+-/, '');
    origin.setName(`paid-${rest}`.slice(0, 100)).catch(() => {});
  }

  await logToGuild(client, claim.guild_id, `💸 <@${userId}> marked **${claim.amount}** (${siteLabel(claim.site)}: ${claim.stake_user}) as paid. Rewards entry #${claim.reward_id}.`);
  return { fresh, notified };
}

/** Disqualifies a claim: cancels its rewards entry, updates the card, tells the member and logs it. Used by the card button and by the website. */
async function dqClaim(client, row, userId, reason = '') {
  const now = Date.now();
  db.prepare('UPDATE claims SET disqualified = 1, dq_by = ?, dq_reason = ?, dq_at = ? WHERE id = ?').run(userId, reason || null, now, row.id);
  db.prepare("UPDATE rewards SET status = 'Cancelled', updated_at = ? WHERE id = ?").run(now, row.reward_id);
  await refreshCard(client, db.prepare('SELECT * FROM claims WHERE id = ?').get(row.id));

  let notified = false;
  try {
    const origin = await client.channels.fetch(row.channel_id);
    await origin.send({
      content: `🚫 ${row.user_id && row.user_id !== '0' ? `<@${row.user_id}>` : row.stake_user} your **${siteLabel(row.site)} ${CATEGORIES[row.category].label}** claim (**${row.amount}**) was disqualified by staff.${reason ? `\n**Reason:** ${reason}` : ''}`,
      allowedMentions: { users: [row.user_id] },
    });
    notified = true;
  } catch { /* channel deleted or no access */ }

  await logToGuild(client, row.guild_id, `🚫 <@${userId}> disqualified ${row.stake_user}'s **${row.amount}** ${siteLabel(row.site)} claim${reason ? ` (${reason})` : ''}. Rewards entry #${row.reward_id} set to Cancelled.`);
  return { notified };
}

/** Registers a claim by hand (the website's "register payout"): rewards entry + claim row + card in the claims channel when one is set. */
async function createClaim(client, { guildId, userId, cat, what, amount, address, stake, site }) {
  site = siteOf(site);
  const now = Date.now();
  const destId = cardDestination(guildId);
  const uid = userId || '0';
  const draft = { guild_id: guildId, channel_id: destId || '0', user_id: uid, category: cat, site, what, amount, address: address || '', stake_user: stake, card_channel_id: destId, paid: 0, screenshot: null };
  const rw = db.prepare(`INSERT INTO rewards (guild_id, label, username, reward, notes, status, created_by, created_at, updated_at, site) VALUES (?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?)`)
    .run(guildId, rewardLabel(cat, site), stake, truncate(`${what} (${amount})`, 200), claimNotes(draft), uid, now, now, site);
  draft.reward_id = Number(rw.lastInsertRowid);
  const cr = db.prepare(`INSERT INTO claims (guild_id, channel_id, user_id, category, site, what, amount, address, stake_user, reward_id, card_channel_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(guildId, draft.channel_id, uid, cat, site, what, amount, draft.address, stake, draft.reward_id, destId);
  const id = Number(cr.lastInsertRowid);
  if (destId) {
    try {
      const dest = await client.channels.fetch(destId);
      const msg = await dest.send({ embeds: [claimEmbed(draft)], components: [claimRow(false)] });
      db.prepare('UPDATE claims SET message_id = ? WHERE id = ?').run(msg.id, id);
    } catch { /* the claim is saved; it just has no card */ }
  }
  return { id, rewardId: draft.reward_id };
}

/** On startup, re-draw cards still waiting for payment so older ones also get the Disqualify button. */
async function refreshOpenCards(client) {
  const rows = db.prepare('SELECT * FROM claims WHERE paid = 0 AND disqualified = 0 AND message_id IS NOT NULL ORDER BY id DESC LIMIT 100').all();
  for (const row of rows) {
    await refreshCard(client, row);
    await new Promise(r => setTimeout(r, 1000));
  }
}

/** Saves a screenshot link on a claim, updates its card and the rewards tracker. */
async function attachScreenshot(client, claim, url) {
  db.prepare('UPDATE claims SET screenshot = ? WHERE id = ?').run(url, claim.id);
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(claim.id);
  db.prepare('UPDATE rewards SET notes = ?, updated_at = ? WHERE id = ?').run(claimNotes(row), Date.now(), row.reward_id);
  await refreshCard(client, row);
}

/** Creates a member's private ticket channel (button on the panel, or opened by staff from the website). Returns { channel } or { existing }. */
async function openTicketChannel(client, guild, userId, username, cat) {
  const c = CATEGORIES[cat];
  if (!c) throw new Error('Unknown ticket type.');
  const existing = guild.channels.cache.find(ch => ch.topic === `ticket:${userId}:${cat}`);
  if (existing) return { existing };
  const s = getSettings(guild.id);
  const me = client.user.id;
  const overwrites = [
    { id: guild.id, deny: [P.ViewChannel] },
    { id: userId, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles] },
    { id: me, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageChannels, P.AttachFiles] },
  ];
  if (s.mod_role) overwrites.push({ id: s.mod_role, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageMessages] });
  const name = `${c.channel}-${String(username || userId).toLowerCase().replace(/[^a-z0-9_-]/g, '')}`.slice(0, 90);
  const parent = await ticketParent(guild, c, s);
  const ch = await guild.channels.create({ name, type: ChannelType.GuildText, parent: parent.id, topic: `ticket:${userId}:${cat}`, permissionOverwrites: overwrites });
  const buttonsRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tk:claim').setLabel('Claim').setStyle(ButtonStyle.Secondary),
    ...(c.claim ? claimButtons(cat) : []),
    new ButtonBuilder().setCustomId('tk:close').setLabel('Close ticket (staff)').setStyle(ButtonStyle.Danger),
  );
  await ch.send({
    content: `<@${userId}>${s.mod_role ? ` <@&${s.mod_role}>` : ''}`,
    embeds: [new EmbedBuilder().setColor('#9146FF').setTitle(`${c.emoji} ${c.label}`).setDescription(`${c.help}\n\nA staff member will be with you soon.`)],
    components: [buttonsRow],
    allowedMentions: { users: [userId], roles: s.mod_role ? [s.mod_role] : [] },
  });
  require('../memberCard').postToTicket(ch, userId, client).catch(() => {});   // website member card, posted when it arrives (never holds the ticket up)
  await logToGuild(client, guild.id, `🎫 **${c.label}** ticket opened for <@${userId}>: ${ch}`);
  return { channel: ch };
}

// ---------- buttons ----------

const buttons = {
  async tk(interaction, [action, cat, site]) {
    const guild = interaction.guild;
    const byCard = () => db.prepare('SELECT * FROM claims WHERE message_id = ?').get(interaction.message.id);

    if (action === 'open') {
      const c = CATEGORIES[cat];
      if (!c) return interaction.reply(eph({ content: '❌ Unknown ticket type.' }));

      let r;
      try { r = await openTicketChannel(interaction.client, guild, interaction.user.id, interaction.user.username, cat); }
      catch (e) { return interaction.reply(eph({ content: `❌ Couldn't create the ticket (I need the Manage Channels permission): ${e.message}` })); }
      if (r.existing) return interaction.reply(eph({ content: `You already have an open **${c.label}** ticket: ${r.existing}` }));
      require('../siteTickets').mirrorOpen(r.channel, interaction.user.id, interaction.user.username, cat).catch(() => {});   // shows on the website too
      return interaction.reply(eph({ content: `✅ Your ticket is ready: ${r.channel}` }));
    }

    if (action === 'claim') {
      if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can claim tickets.' }));
      return interaction.reply({ content: `🙋 <@${interaction.user.id}> is handling this ticket.`, allowedMentions: { parse: [] } });
    }

    // "Stake claim": works in tickets and in any chat where a mod posted /claimform
    if (action === 'details') {
      const info = ticketInfo(interaction.channel.topic);
      const key = cat || info?.cat;
      if (!CATEGORIES[key]?.claim) return interaction.reply(eph({ content: '❌ Claim details aren\'t available here.' }));
      if (info && info.userId !== interaction.user.id && !isMod(interaction)) {
        return interaction.reply(eph({ content: '❌ Only the ticket owner or staff can fill this in.' }));
      }
      if (!cardDestination(guild.id)) {
        return interaction.reply(eph({ content: '❌ Staff haven\'t set a claims channel yet. Please ask a mod to run `/setup set claims_channel`.' }));
      }
      const st = require('../siteTickets');
      const owner = info ? info.userId : interaction.user.id;
      // Stake username + wallet linked on the website, to fill the form in. Discord only gives 3 s to open the form, so this is a quick try:
      // if the site is slow or the connection fails, the form opens empty and the website account is checked again (with more time) when it is sent.
      const acc = await st.lookup(owner, 2000);
      if (st.siteLoginRequired() && acc.found === null && !acc.transient) {   // the site answered but refused: say why now, not after the form
        return interaction.reply(eph({ content: `⚠️ I couldn't check the website account (${acc.why}). Please try again in a minute, or tell a mod.` }));
      }
      if (st.siteLoginRequired() && acc.found === false) {
        const login = `${require('../bridge').SITE}/login.php`;
        return interaction.reply(eph({ content: owner === interaction.user.id
          ? `🔒 Claims are only open to members who have logged in on the website.\nLog in with Discord here: ${login}\nThen press the button again.`
          : `🔒 <@${owner}> hasn't logged in on the website yet (${login}). They need to do that before a claim can be filled in.`, allowedMentions: { parse: [] } }));
      }
      const prof = acc.p;
      return interaction.showModal(claimModal(key, 0, siteOf(site), { stake_user: prof?.stake_username, address: prof?.eth_address }));
    }

    if (action === 'edit') {
      const claim = byCard();
      if (!claim) return interaction.reply(eph({ content: '❌ Claim not found.' }));
      if (claim.paid) return interaction.reply(eph({ content: '✅ This claim has already been paid.' }));
      if (claim.disqualified) return interaction.reply(eph({ content: '🚫 This claim was disqualified.' }));
      if (claim.user_id !== interaction.user.id && !isMod(interaction)) return interaction.reply(eph({ content: '❌ Only the member or staff can edit this.' }));
      return interaction.showModal(claimModal(claim.category, claim.id, claim.site, claim));
    }

    if (action === 'paid') {
      if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can mark a claim as paid.' }));
      const claim = byCard();
      if (!claim) return interaction.reply(eph({ content: '❌ No claim found for this card.' }));
      if (claim.paid) return interaction.reply(eph({ content: 'Already marked as paid.' }));
      if (claim.disqualified) return interaction.reply(eph({ content: '🚫 This claim was disqualified.' }));

      await interaction.deferUpdate();
      const { notified } = await payClaim(interaction.client, claim, interaction.user.id);
      return interaction.followUp(eph({ content: notified
        ? `✅ Marked as paid. I told the member in <#${claim.channel_id}>.`
        : '✅ Marked as paid, but I couldn\'t notify the member in their channel.' }));
    }

    if (action === 'dq') {
      if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can disqualify a claim.' }));
      const claim = byCard();
      if (!claim) return interaction.reply(eph({ content: '❌ No claim found for this card.' }));
      if (claim.paid) return interaction.reply(eph({ content: '✅ This claim is already paid, so it can\'t be disqualified.' }));
      if (claim.disqualified) return interaction.reply(eph({ content: '🚫 Already disqualified.' }));
      return interaction.showModal(new ModalBuilder().setCustomId(`tkdq:${claim.id}`).setTitle('Disqualify this claim').addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Reason (sent to the member)')
          .setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(false)
          .setPlaceholder('Optional, e.g. Duplicate claim / wrong screenshot'))));
    }

    if (action === 'close') {
      if (!isMod(interaction)) return interaction.reply(eph({ content: '❌ Only staff can close tickets.' }));
      if (!ticketInfo(interaction.channel.topic)) return interaction.reply(eph({ content: '❌ This isn\'t a ticket channel.' }));
      await interaction.reply('🔒 Closing this ticket in 5 seconds…');
      require('../siteTickets').mirrorState(interaction.channel.id, true, interaction.user.username).catch(() => {});
      await logToGuild(interaction.client, guild.id, `🎫 Ticket **${interaction.channel.name}** closed by <@${interaction.user.id}>.`);
      const ch = interaction.channel;           // last transcript sync (this "Closing" line included), then delete
      setTimeout(() => require('../transcripts').closeChannel(ch).finally(() => ch.delete().catch(() => {})), 5000);
    }
  },
};

// ---------- modal ----------

const modals = {
  async tkclaim(interaction, [cat, claimIdStr, siteStr]) {
    const c = CATEGORIES[cat];
    if (!c?.claim) return interaction.reply(eph({ content: '❌ Unknown claim type.' }));
    const claimId = Number(claimIdStr);
    const site = siteOf(siteStr);
    const info = ticketInfo(interaction.channel?.topic);

    const v = id => interaction.fields.getTextInputValue(id).trim();
    const f = { what: v('what'), amount: v('amount'), address: v('address'), stake_user: v('stake_user') };
    if (!ETH_ADDRESS.test(f.address)) return interaction.reply(eph({ content: BAD_ADDRESS }));
    const now = Date.now();

    // ----- editing an existing claim -----
    if (claimId) {
      const row = db.prepare('SELECT * FROM claims WHERE id = ? AND guild_id = ?').get(claimId, interaction.guildId);
      if (!row) return interaction.reply(eph({ content: '❌ Claim not found.' }));
      if (row.paid) return interaction.reply(eph({ content: '✅ This claim has already been paid.' }));
      if (row.disqualified) return interaction.reply(eph({ content: '🚫 This claim was disqualified.' }));
      if (row.user_id !== interaction.user.id && !isMod(interaction)) return interaction.reply(eph({ content: '❌ Not allowed.' }));
      db.prepare('UPDATE claims SET what = ?, amount = ?, address = ?, stake_user = ? WHERE id = ?').run(f.what, f.amount, f.address, f.stake_user, row.id);
      const fresh = db.prepare('SELECT * FROM claims WHERE id = ?').get(row.id);
      db.prepare('UPDATE rewards SET username = ?, reward = ?, notes = ?, updated_at = ? WHERE id = ?')
        .run(f.stake_user, truncate(`${f.what} (${f.amount})`, 200), claimNotes(fresh), now, row.reward_id);
      await refreshCard(interaction.client, fresh);
      return interaction.reply(eph({ content: '✅ Claim details updated.' }));
    }

    // ----- new claim -----
    if (info && info.userId !== interaction.user.id && !isMod(interaction)) {
      return interaction.reply(eph({ content: '❌ Only the ticket owner or staff can do that.' }));
    }
    const userId = info ? info.userId : interaction.user.id;
    const destId = cardDestination(interaction.guildId);
    if (!destId) return interaction.reply(eph({ content: '❌ Staff haven\'t set a claims channel yet (`/setup set claims_channel`).' }));

    // One active submission per member per category and site: a new one is allowed once the old one is paid or disqualified
    const active = db.prepare("SELECT id FROM claims WHERE guild_id = ? AND user_id = ? AND category = ? AND COALESCE(site, 'stake') = ? AND paid = 0 AND disqualified = 0 LIMIT 1")
      .get(interaction.guildId, userId, cat, site);
    if (active) {
      return interaction.reply(eph({ content: `❌ ${userId === interaction.user.id ? 'You already have' : 'This member already has'} an active **${siteLabel(site)} ${c.label}** submission that hasn't been paid yet. `
        + 'Staff are handling it — a new one can be submitted once it is paid or removed. To change the details, ask staff to edit it.' }));
    }

    await interaction.deferReply(eph());
    const st = require('../siteTickets');
    if (st.siteLoginRequired()) {                                    // claims are for website members: checked here with time to spare
      const acc = await st.lookup(userId, 20_000);
      if (acc.found === null) {
        return interaction.editReply({ content: `⚠️ I couldn't check the website account (${acc.why}). Nothing was sent. Please try again in a minute.` });
      }
      if (acc.found === false) {
        const login = `${require('../bridge').SITE}/login.php`;
        return interaction.editReply({ content: userId === interaction.user.id
          ? `🔒 Claims are only open to members who have logged in on the website.\nLog in with Discord here: ${login}\nThen send the claim again.`
          : `🔒 <@${userId}> hasn't logged in on the website yet (${login}). They need to do that before a claim can be sent.`, allowedMentions: { parse: [] } });
      }
      if (db.prepare("SELECT id FROM claims WHERE guild_id = ? AND user_id = ? AND category = ? AND COALESCE(site, 'stake') = ? AND paid = 0 AND disqualified = 0 LIMIT 1")
        .get(interaction.guildId, userId, cat, site)) {                // a second submit landed while we were asking the site
        return interaction.editReply({ content: `❌ ${userId === interaction.user.id ? 'You already have' : 'This member already has'} an active **${siteLabel(site)} ${c.label}** submission that hasn't been paid yet.` });
      }
    }

    const draft = { ...f, guild_id: interaction.guildId, channel_id: interaction.channelId, user_id: userId, category: cat, site, card_channel_id: destId, paid: 0, screenshot: null };
    const res = db.prepare(`INSERT INTO rewards (guild_id, label, username, reward, notes, status, created_by, created_at, updated_at, site)
                            VALUES (?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?)`)
      .run(interaction.guildId, rewardLabel(cat, site), f.stake_user, truncate(`${f.what} (${f.amount})`, 200), claimNotes(draft), userId, now, now, site);
    draft.reward_id = Number(res.lastInsertRowid);
    // Saved before the card is posted, so two quick submissions can't both slip past the check above
    const claimRes = db.prepare(`INSERT INTO claims (guild_id, channel_id, user_id, category, site, what, amount, address, stake_user, reward_id, card_channel_id)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(interaction.guildId, interaction.channelId, userId, cat, site, f.what, f.amount, f.address, f.stake_user, draft.reward_id, destId);
    const newClaimId = Number(claimRes.lastInsertRowid);

    try {
      const dest = await interaction.client.channels.fetch(destId);
      const msg = await dest.send({ embeds: [claimEmbed(draft)], components: [claimRow(false)] });
      db.prepare('UPDATE claims SET message_id = ? WHERE id = ?').run(msg.id, newClaimId);
    } catch (e) {
      db.prepare('DELETE FROM claims WHERE id = ?').run(newClaimId);
      db.prepare('DELETE FROM rewards WHERE id = ?').run(draft.reward_id);
      return interaction.editReply({ content: `❌ I couldn't post your claim to the staff channel (${e.message}). Please tell a mod.` });
    }

    const shot = c.screenshot ? '\n📎 **Now upload your screenshot in this chat** (or use `/screenshot`).' : '';
    return interaction.editReply({ content: `✅ Your **${siteLabel(site)}** claim was submitted to staff.${shot}` });
  },

  // Staff pressed Disqualify on a claim card and filled in the (optional) reason
  async tkdq(interaction, [claimIdStr]) {
    if (!requireMod(interaction)) return;
    const row = db.prepare('SELECT * FROM claims WHERE id = ? AND guild_id = ?').get(Number(claimIdStr), interaction.guildId);
    if (!row) return interaction.reply(eph({ content: '❌ Claim not found.' }));
    if (row.paid) return interaction.reply(eph({ content: '✅ This claim is already paid, so it can\'t be disqualified.' }));
    if (row.disqualified) return interaction.reply(eph({ content: '🚫 Already disqualified.' }));
    await interaction.deferReply(eph());

    const reason = interaction.fields.getTextInputValue('reason').trim();
    const { notified } = await dqClaim(interaction.client, row, interaction.user.id, reason);
    return interaction.editReply({ content: `🚫 Claim disqualified and the rewards entry is now Cancelled. ${notified ? 'The member was told in their chat.' : 'I couldn\'t reach the member\'s chat.'} They can submit a new claim for this category.` });
  },
};

module.exports = { data, execute, buttons, modals, CATEGORIES, SCREENSHOT_CATEGORIES, attachScreenshot, payClaim, dqClaim, createClaim, refreshCard, claimNotes, rewardLabel, claimButtons, refreshOpenCards, openTicketChannel };
