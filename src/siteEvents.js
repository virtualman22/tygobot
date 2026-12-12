/**
 * siteEvents.js — DMs for event sign-ups (the website's Events page, e.g. a poker night).
 * When staff approve or decline a sign-up on admin_events.php with "Send it to them as a Discord DM" ticked,
 * the site sends 'event.notify' {user_id, event, when, status, message, stake} over the bridge and this DMs the member.
 * If their DMs are closed it says so in the log channel; they still see the answer on the website.
 */
const { EmbedBuilder } = require('discord.js');
const { logToGuild, truncate } = require('./utils');

const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n);

async function notifyEvent(client, guildId, d, siteUrl = '') {
  const uid = String(d.user_id || '').replace(/\D/g, '');
  if (!uid || !['approved', 'declined'].includes(d.status)) return false;
  const event = clean(d.event, 80) || 'the event';
  const approved = d.status === 'approved';
  const embed = new EmbedBuilder()
    .setColor(approved ? '#2ECC71' : '#E74C3C')
    .setTitle(approved ? `🃏 You're in: ${truncate(event, 200)}` : `Sign-up for ${truncate(event, 200)}`)
    .setDescription(truncate(clean(d.message, 1000) || (approved ? 'Your sign-up was approved. See you there!' : "Your sign-up wasn't picked this time."), 1500))
    .setTimestamp(new Date());
  const fields = [];
  if (approved && clean(d.when, 80)) fields.push({ name: 'When', value: clean(d.when, 80), inline: true });
  if (clean(d.stake, 32)) fields.push({ name: 'Stake username', value: clean(d.stake, 32), inline: true });
  if (fields.length) embed.addFields(fields);
  if (siteUrl) embed.setURL(`${siteUrl}/?page=events.php`);
  try {
    const u = await client.users.fetch(uid);
    await u.send({ embeds: [embed] });
    return true;
  } catch (e) {
    await logToGuild(client, guildId, `📭 Couldn't DM <@${uid}> that they were ${d.status} for **${event}**: ${e.code === 50007 ? 'their DMs are closed' : e.message}. They can still see it on the Events page.`);
    return false;
  }
}

module.exports = { notifyEvent };
