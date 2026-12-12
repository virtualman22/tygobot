/**
 * payouts.js — what members see when a payout is marked paid.
 *
 *   postPayout   "Confirm & post" on the website: a short public post in the payouts channel (/setup payouts_channel).
 *                It never shows the amount: money in the description ($25, 0.01 BTC, 500 USDT…) is taken out too.
 *                The member is shown by name (a mention, but nobody gets pinged).
 *   dmPaid       a DM to the winner, for payouts that were added by hand (they have no ticket to tell them in).
 */
const { EmbedBuilder } = require('discord.js');
const { getSettings } = require('./db');
const { logToGuild, truncate } = require('./utils');
const { siteLabel, payoutReminder } = require('./sites');

const KIND = { giveaway: 'giveaway win', bonus: 'bonus', milestone: 'milestone reward', lossback: 'lossback', other: 'reward' };
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** Takes amounts out of a free-text label: "Weekly $500 giveaway" -> "Weekly giveaway". */
function stripMoney(s) {
  return clean(s, 200)
    .replace(/[$€£]\s?\d[\d,.]*\s?[km]?\b/gi, '')
    .replace(/\b\d[\d,.]*\s?[km]?\s?(usd|usdt|usdc|btc|eth|ltc|sol|doge|eur|dollars?|bucks)\b/gi, '')
    .replace(/\b(usd|usdt|usdc|btc|eth|ltc|sol|doge)\s?\d[\d,.]*\b/gi, '')
    .replace(/\(\s*\)|\[\s*\]/g, '').replace(/\s+([,.:;!])/g, '$1').replace(/\s{2,}/g, ' ').replace(/^[\s,.:;-]+|[\s,:;-]+$/g, '').trim();
}

/** @param p {user_id, user, what, kind, site} */
async function postPayout(client, guildId, p) {
  const chId = guildId && getSettings(guildId).payouts_channel;
  if (!chId) { await logToGuild(client, guildId, '📭 A payout was confirmed with "post", but no payouts channel is set (`/setup set payouts_channel:`).'); return false; }
  const kind = KIND[p.kind] ? p.kind : 'other';
  const uid = String(p.user_id || '').replace(/\D/g, '');
  const who = uid ? `<@${uid}>` : `**${truncate(clean(p.user, 80) || 'A member', 80)}**`;
  // a milestone's text is the goal reached ("$10,000 wagered"), not the payout: keep it; everything else loses its amounts
  const what = kind === 'milestone' ? clean(p.what, 150) : stripMoney(p.what);
  const embed = new EmbedBuilder().setColor('#2ECC71').setTitle('💸 Payout sent')
    .setDescription(`${who} just got paid for their **${siteLabel(p.site)} ${KIND[kind]}**.${what ? `\n> ${truncate(what, 150)}` : ''}`)
    .setTimestamp(new Date());
  try {
    const ch = await client.channels.fetch(chId);
    await ch.send({ embeds: [embed], allowedMentions: { parse: [] } });
    return true;
  } catch (e) {
    await logToGuild(client, guildId, `📭 Couldn't post a payout in <#${chId}>: ${e.message}`);
    return false;
  }
}

/** DM: "your payment was sent". Returns true when it was delivered. */
async function dmPaid(client, guildId, userId, { amount, what, site }) {
  const uid = String(userId || '').replace(/\D/g, '');
  if (!uid || uid === '0') return false;
  const guildName = client.guilds.cache.get(guildId)?.name || 'the server';
  const embed = new EmbedBuilder().setColor('#2ECC71').setTitle('✅ Your payout has been sent!')
    .setDescription(`Your payout from **${guildName}**${what ? ` for **${truncate(clean(what, 150), 150)}**` : ''}${amount ? ` (**${truncate(clean(amount, 100), 100)}**)` : ''} has been sent. Please check your wallet. If it hasn't arrived within a few hours, open a ticket.\n\n${payoutReminder(site)}`);
  try {
    const u = await client.users.fetch(uid);
    await u.send({ embeds: [embed] });
    return true;
  } catch (e) {
    await logToGuild(client, guildId, `📭 Couldn't DM <@${uid}> that their payout was sent: ${e.code === 50007 ? 'their DMs are closed' : e.message}.`);
    return false;
  }
}

module.exports = { postPayout, dmPaid, stripMoney };
