const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');
const { db } = require('../db');
const { eph, isMod } = require('../utils');
const bridge = require('../bridge');

const ch = id => (id ? `<#${id}>` : '*not set*');
const ago = ms => (ms ? `<t:${Math.floor(ms / 1000)}:R>` : '*never*');

const data = new SlashCommandBuilder()
  .setName('sitelink')
  .setDescription('Website link: Guess The Balance + tickets')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand(s => s.setName('status').setDescription('Is the bot connected to the website?'))
  .addSubcommand(s => s.setName('test').setDescription('Post a test message in the GTB channel and the site-tickets channel'))
  .addSubcommand(s => s.setName('netcheck').setDescription('Network test: can the bot\'s server open a connection to the website? Shows the bot\'s IP'));

/** Opens a plain TCP connection (no request) and reports how long it took, or why it failed. IPv4 only, like the bot's requests. */
function tcpTime(host, port = 443, timeoutMs = 10_000) {
  const net = require('net');
  return new Promise(resolve => {
    const t0 = Date.now();
    const sock = net.connect({ host, port, family: 4 });
    const done = r => { sock.destroy(); resolve(r); };
    sock.setTimeout(timeoutMs, () => done({ ok: false, why: `no answer in ${timeoutMs / 1000}s` }));
    sock.once('connect', () => done({ ok: true, ms: Date.now() - t0, ip: sock.remoteAddress }));
    sock.once('error', e => done({ ok: false, why: e.code || e.message }));
  });
}
const fmtTcp = r => (r.ok ? `✅ ${r.ms} ms` : `❌ ${r.why}`);
/** "2026-12-16 20:57:03.412 UTC": exact enough for Hostinger to find the attempt in their firewall logs. */
const utc = ms => new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC');
/** Step 2: the secure (TLS) handshake on its own. A firewall that lets the connection open and then cuts it shows up here. */
function tlsTime(host, timeoutMs = 10_000, ip = '') {
  const tls = require('tls');
  return new Promise(resolve => {
    const t0 = Date.now(), at = utc(t0);
    // ip given: connect to that IP WITHOUT the domain name (no SNI), like "openssl s_client -connect ip:443". The server then
    // shows its default certificate, which doesn't match: only whether the handshake finishes matters here.
    const sock = ip ? tls.connect({ host: ip, port: 443, family: 4, rejectUnauthorized: false })
                    : tls.connect({ host, port: 443, servername: host, family: 4 });
    const done = r => { sock.destroy(); resolve(r); };
    sock.setTimeout(timeoutMs, () => done({ ok: false, why: `no answer in ${timeoutMs / 1000}s`, at }));
    sock.once('secureConnect', () => done({ ok: true, ms: Date.now() - t0, at }));
    sock.once('error', e => done({ ok: false, why: e.code || e.message, at, ms: Date.now() - t0 }));
  });
}
/** Step 3: a real request to the bridge, without the secret (the site should answer 401 at once). */
async function httpTime(base = bridge.SITE, timeoutMs = 20_000) {
  const t0 = Date.now(), at = utc(t0);
  try {
    const r = await fetch(`${base}/api_bridge.php?action=ping`, { signal: AbortSignal.timeout(timeoutMs) });
    await r.text().catch(() => '');
    return { ok: r.status === 401 || r.ok, ms: Date.now() - t0, why: `HTTP ${r.status}`, status: r.status, at };
  } catch (e) { return { ok: false, at, ms: Date.now() - t0, why: e?.cause?.code || (e?.name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000}s` : e?.message || 'failed') }; }
}
const fmtHttp = r => (r.ok ? `✅ answered in ${r.ms} ms (${r.why}, as expected)` : `❌ ${r.why}`);

async function netcheck(interaction) {
  await interaction.deferReply({ flags: 64 });
  const host = (() => { try { return new URL(bridge.SITE).hostname; } catch { return ''; } })();
  if (!host) return interaction.editReply('⚪ SITE_URL is not set.');
  const relay = bridge.API_BASE !== bridge.SITE ? bridge.API_BASE : '';
  const siteIp = await new Promise(r => require('dns').lookup(host, { family: 4 }, (e, a) => r(e ? '' : a)));
  const [ip, site1, site2, site3, discord, google, tls1, tls2, http1, viaRelay, noSni] = await Promise.all([
    fetch('https://api.ipify.org', { signal: AbortSignal.timeout(6000) }).then(r => r.text()).then(t => (/^[\d.:a-f]+$/i.test(t.trim()) ? t.trim() : '?')).catch(() => '?'),
    tcpTime(host), new Promise(r => setTimeout(r, 300)).then(() => tcpTime(host)), new Promise(r => setTimeout(r, 600)).then(() => tcpTime(host)),
    tcpTime('discord.com'), tcpTime('www.google.com'),
    tlsTime(host), new Promise(r => setTimeout(r, 400)).then(() => tlsTime(host)), httpTime(),
    relay ? httpTime(relay) : null,
    siteIp ? new Promise(r => setTimeout(r, 800)).then(() => tlsTime(host, 10_000, siteIp)) : { ok: false, why: 'DNS lookup failed' },
  ]);
  const tlsOk = [tls1, tls2].filter(r => r.ok).length;
  const siteOk = [site1, site2, site3].filter(r => r.ok).length;
  const othersOk = discord.ok && google.ok;
  const verdict = siteOk === 3 && tlsOk === 2 && http1.ok ? '🟢 The bot\'s server can reach the website and gets answers. If requests still fail, the site is slow to answer (see Connection in `/sitelink status`).'
    : siteOk === 3 && othersOk ? `🔴 The connection to the website **opens, then the website's server cuts it off** (${tlsOk < 2 ? 'during the secure HTTPS handshake' : 'when the request is sent'}). `
      + `That is a security filter on Hostinger's server (web application firewall / Imunify360 / ModSecurity), not the IP block list or hPanel's IP Manager. `
      + `Send this to Hostinger support and ask them to whitelist **${ip}** in the server's WAF / Imunify360.`
    : !othersOk ? '🟠 The bot\'s server can\'t reach other websites either: a problem on Railway\'s side, not the website.'
    : `🔴 The website **does not accept connections from the bot's server** (${siteOk}/3 got through) while other websites work. `
      + `The website's host (Hostinger) is blocking or dropping this IP: send this to Hostinger support and ask them to unblock **${ip}** (hPanel's IP Manager alone does not fix this).`;
  return interaction.editReply({ embeds: [new EmbedBuilder().setColor((siteOk === 3 && tlsOk === 2 && http1.ok) || viaRelay?.ok ? '#2ECC71' : '#E74C3C').setTitle('🌐 Website link: network check')
    .addFields(
      { name: 'Bot\'s outgoing IP (Railway)', value: `\`${ip}\``, inline: true },
      { name: `Connect to ${host}${site1.ip ? ` (${site1.ip})` : ''}`, value: [site1, site2, site3].map(fmtTcp).join(' · '), inline: false },
      { name: 'Secure handshake (HTTPS)', value: [tls1, tls2].map(fmtTcp).join(' · '), inline: false },
      { name: `Handshake to ${siteIp || 'the IP'} without the domain name (no SNI)`, value: fmtTcp(noSni) + (tlsOk < 2 ? (noSni.ok ? '\n→ only connections naming the domain are reset: the filter is tied to the domain' : '\n→ reset as well: the filter is tied to the IP, not the domain') : ''), inline: false },
      { name: 'Request to the website', value: fmtHttp(http1), inline: false },
      ...(relay ? [{ name: `Request through the relay (${relay.replace(/^https?:\/\//, '')}), what the bot uses`, value: fmtHttp(viaRelay) + (viaRelay.ok ? '\n✅ The bot reaches the website through the relay, even if the direct lines above fail.' : ''), inline: false }] : []),
      { name: 'Connect to discord.com', value: fmtTcp(discord), inline: true },
      { name: 'Connect to google.com', value: fmtTcp(google), inline: true },
      { name: 'What this means', value: verdict },
      ...(() => {
        const bad = [[tls1, 'TLS handshake (SNI tygogambles.com)'], [tls2, 'TLS handshake (SNI tygogambles.com)'], [http1, 'HTTPS request to /api_bridge.php'], [noSni, 'TLS handshake without SNI']].filter(([r]) => r && !r.ok);
        if (!bad.length) return [];
        const lines = bad.map(([r, what]) => `${r.at} · ${ip} → ${site1.ip || host}:443 · ${what} · ${r.why}${r.ms != null ? ` after ${r.ms} ms` : ''}`);
        if (bridge.state.lastErrorAt) lines.push(`${utc(bridge.state.lastErrorAt)} · ${ip} → ${site1.ip || host}:443 · bot's last regular check · ${bridge.state.lastError || 'failed'}`);
        return [{ name: 'Failed attempts (copy this for Hostinger support)', value: '```\n' + lines.join('\n').slice(0, 990) + '\n```' }];
      })(),
    ).setTimestamp()] });
}

async function execute(interaction) {
  const sub = interaction.options.getSubcommand();
  const st = bridge.state;
  const sync = require('../siteSync').state;
  if (sub === 'status') {
    const open = db.prepare("SELECT COUNT(*) c FROM site_tickets").get().c;
    return interaction.reply(eph({ embeds: [new EmbedBuilder().setColor(bridge.enabled() ? (st.lastError ? '#E74C3C' : '#2ECC71') : '#95A5A6').setTitle('🔗 Website link')
      .addFields(
        { name: 'Connection', value: !bridge.enabled() ? '⚪ Off. Set `SITE_URL` and `BRIDGE_SECRET` on Railway.' : st.lastError ? `🔴 Error: ${st.lastError}` : st.lastOk ? `🟢 Connected, last check ${ago(st.lastOk)}` : '🟡 Starting…' },
        { name: 'Checking the site', value: !bridge.enabled() ? '-' : (st.fails ? `⏳ site unreachable ${st.fails}× in a row, slowing down: next try in ${Math.max(0, Math.round((st.nextAt - Date.now()) / 1000))}s`
            : `${Date.now() < st.busyUntil ? `every ${bridge.POLL_MS / 1000}s (busy)` : `every ${bridge.IDLE_MS / 1000}s (quiet)`}`)
            + `\nWoken by the site: ${st.wakes ? `${st.wakes}× since start, last ${ago(st.lastWake)}` : 'not yet (normal right after a restart; if it stays at 0 while things happen on the site, the site can\'t reach the bot and events come in on the slow check)'}`, inline: false },
        { name: 'Site', value: (bridge.SITE || '*SITE_URL not set*') + (bridge.API_BASE !== bridge.SITE ? `\nrequests through the relay ${bridge.API_BASE.replace(/^https?:\/\//, '')}` : ''), inline: true },
        { name: 'GTB channel', value: ch(bridge.gtbChannelId()), inline: true },
        { name: 'Site tickets channel', value: ch(bridge.ticketChannelId()), inline: true },
        { name: 'Alt alerts channel', value: ch(bridge.altChannelId()), inline: true },
        { name: 'Claim forms', value: require('../siteTickets').siteLoginRequired() ? '🔒 only members who logged in on the website' : 'open to everyone', inline: true },
        { name: 'Handled / dropped', value: `${st.handled} / ${st.dropped}`, inline: true },
        { name: 'Tickets mirrored', value: String(open), inline: true },
        { name: 'Discord tickets on the site', value: process.env.ENABLE_PRIVILEGED_INTENTS === 'true' ? '✅ messages in ticket channels are mirrored both ways' : '⚠️ opening/closing is mirrored, but I can\'t read the messages: set ENABLE_PRIVILEGED_INTENTS=true (and enable Message Content Intent in the Developer Portal)', inline: false },
        { name: 'Payout records on site', value: sync.error ? `🔴 ${sync.error}`
          : st.lastError ? `🟡 ${sync.total} records, nothing new to send (anything new would fail too while the link is down)`
          : sync.last ? `✅ ${sync.total} records, last sync ${ago(sync.last)}` : '🟡 first sync pending', inline: false },
      )] }));
  }
  if (sub === 'netcheck') return netcheck(interaction);
  if (sub === 'test') {
    const out = [];
    for (const [label, id] of [['GTB channel', bridge.gtbChannelId()], ['Site tickets channel', bridge.ticketChannelId()]]) {
      const c = id ? await interaction.client.channels.fetch(id).catch(() => null) : null;
      if (!c) { out.push(`❌ ${label}: not set or I can't see it`); continue; }
      try { await c.send(`✅ Website link test from <@${interaction.user.id}>.`); out.push(`✅ ${label}: ${c}`); }
      catch (e) { out.push(`❌ ${label}: ${c} — ${e.message}`); }
    }
    return interaction.reply(eph({ content: out.join('\n') }));
  }
}

// ───────── buttons + modals on the mirrored ticket cards ─────────
const noStaff = i => i.reply(eph({ content: '❌ You need the Manage Messages permission (or the mod role) to handle tickets.' }));

async function relay(interaction, body, okText) {
  await interaction.deferReply({ flags: 64 });
  let j;
  try { j = await bridge.api('POST', { ...body, discord_id: interaction.user.id }); }
  catch (e) { return interaction.editReply(`❌ Could not reach the website: ${e.message}`); }
  return interaction.editReply(j.ok ? okText : `❌ ${j.error || 'The website refused that.'}`);
}

const buttons = {
  async sl(interaction, [action, id]) {
    if (!isMod(interaction)) return noStaff(interaction);
    if (action === 'reply' || action === 'note') {
      const note = action === 'note';
      return interaction.showModal(new ModalBuilder().setCustomId(`sl:${action}:${id}`).setTitle(note ? 'Internal note (staff only)' : 'Reply to the member')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('text').setLabel(note ? 'Note' : 'Message').setStyle(TextInputStyle.Paragraph)
          .setMaxLength(1500).setRequired(true).setPlaceholder(note ? 'Only staff can see this' : 'This is sent to the member on the website'))));
    }
    if (action === 'claim') return relay(interaction, { action: 'ticket_claim', ticket_id: id }, '✅ You claimed this ticket.');
    if (action === 'close') return relay(interaction, { action: 'ticket_close', ticket_id: id }, '✅ Ticket closed.');
    if (action === 'reopen') return relay(interaction, { action: 'ticket_reopen', ticket_id: id }, '✅ Ticket reopened.');
  },
};

const modals = {
  async sl(interaction, [action, id]) {
    if (!isMod(interaction)) return noStaff(interaction);
    const text = interaction.fields.getTextInputValue('text').trim();
    if (!text) return interaction.reply(eph({ content: '❌ Write something first.' }));
    return relay(interaction, { action: 'ticket_reply', ticket_id: id, text, note: action === 'note' },
      action === 'note' ? '📝 Note saved (staff only). It shows up in the thread in a few seconds.' : '✅ Sent to the member. It shows up in the thread in a few seconds.');
  },
};

module.exports = { data, execute, buttons, modals };
