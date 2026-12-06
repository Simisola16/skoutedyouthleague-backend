const webpush = require('web-push');
const PushSubscription = require('../models/PushSubscription');

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BPVZF8chhf-_Ew3GxAF72uCUi4LU7-aEcYm0Ye1oBLmOYe6sUeBDDBWI-3_1BjeoM_zjI8TRfJOSWEnVcReXkvw';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'tg2KE5cRFW0fodcufv1oXImecJ9pFgPcUMYJpKAGffI';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:tournaments@skoutedyouthleague.com';

const APP_URL = (process.env.CLIENT_URL || 'https://skoutedyouthleague.com').replace(/\/+$/, '');
const DEFAULT_ICON = `${APP_URL}/icon-192.png`;
const DEFAULT_BADGE = `${APP_URL}/badge-96.png`;

const DEFAULT_ACTIONS = [
  { action: 'open', title: 'Live Scores' },
  { action: 'standings', title: 'Standings' }
];

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    console.log('[WebPush] VAPID details initialized successfully.');
  } catch (err) {
    console.error('[WebPush] Error setting VAPID details:', err.message);
  }
}

function formatPlayerLabel(player, fallback = 'Player') {
  if (!player) return fallback;
  const fullName = player.name
    || (player.firstName ? `${player.firstName} ${player.lastName || ''}`.trim() : '')
    || fallback;
  const hasJersey = player.jerseyNumber !== undefined && player.jerseyNumber !== null && player.jerseyNumber !== '';
  return hasJersey ? `#${player.jerseyNumber} ${fullName}` : fullName;
}

function formatVenueShort(fixture) {
  const raw = typeof fixture?.venue === 'string' ? fixture.venue.trim() : '';
  return raw || 'Lekan Salami Stadium';
}

function buildPushOptions(payload = {}, defaultTtl = 3600) {
  return {
    urgency: payload.urgency || 'high',
    TTL: typeof payload.ttl === 'number' && payload.ttl >= 0 ? payload.ttl : defaultTtl
  };
}

function buildNotificationPayload(payload = {}) {
  const primaryUrl = payload.url || `${APP_URL}/fixtures`;
  const secondaryUrl = payload.secondaryUrl || `${APP_URL}/table`;
  const actions = Array.isArray(payload.actions) && payload.actions.length > 0
    ? payload.actions.slice(0, 2)
    : DEFAULT_ACTIONS;

  const notification = {
    title: payload.title || 'Skouted Youth League',
    body: payload.body || 'Live matchday update',
    icon: payload.icon || DEFAULT_ICON,
    badge: payload.badge || DEFAULT_BADGE,
    vibrate: Array.isArray(payload.vibrate) ? payload.vibrate : [250, 90, 250],
    renotify: payload.renotify !== false,
    requireInteraction: Boolean(payload.requireInteraction),
    timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : Date.now(),
    dir: 'ltr',
    lang: 'en',
    actions,
    data: {
      url: primaryUrl,
      secondaryUrl,
      ...(payload.actionUrls ? { actionUrls: payload.actionUrls } : {}),
      ...(payload.data || {})
    }
  };

  if (payload.tag && typeof payload.tag === 'string' && payload.tag.trim()) {
    notification.tag = payload.tag.trim();
  }

  if (payload.silent === true) {
    notification.silent = true;
  }

  if (payload.image && typeof payload.image === 'string' && payload.image.trim()) {
    notification.image = payload.image.trim();
  }

  return JSON.stringify(notification);
}

class PushNotificationService {
  /**
   * Broadcast push payload to matched subscribers in DB
   */
  async sendToSubscribers(payload, filter = {}) {
    try {
      const subs = await PushSubscription.find(filter).lean();
      if (!subs.length) {
        console.log('[WebPush] No subscribers found for filter:', filter);
        return { sent: 0, failed: 0 };
      }

      console.log(`[WebPush] Dispatching high-priority notification to ${subs.length} device(s)...`);

      const jsonPayload = buildNotificationPayload(payload);
      const pushOptions = buildPushOptions(payload, 3600);

      const promises = subs.map(async (sub) => {
        const pushSubscription = {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys.p256dh,
            auth: sub.keys.auth
          }
        };

        try {
          await webpush.sendNotification(pushSubscription, jsonPayload, pushOptions);
          return { success: true };
        } catch (err) {
          // If status is 410 (Gone) or 404 (Not Found), subscriber uninstalled or subscription expired
          if (err.statusCode === 410 || err.statusCode === 404) {
            console.log(`[WebPush] Removing expired subscription: ${sub._id}`);
            await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
          } else {
            console.warn(`[WebPush] Push failed for ${sub._id}:`, err.message);
          }
          return { success: false, error: err.message };
        }
      });

      const results = await Promise.allSettled(promises);
      const sent = results.filter(r => r.status === 'fulfilled' && r.value?.success).length;
      const failed = subs.length - sent;

      console.log(`[WebPush] Completed dispatch: ${sent} sent, ${failed} failed.`);
      return { sent, failed };
    } catch (err) {
      console.error('[WebPush] Broadcast error:', err);
      return { sent: 0, failed: 0, error: err.message };
    }
  }

  /**
   * 1. Kickoff Notification
   */
  async notifyKickoff(fixture) {
    if (!fixture) return;
    const home = fixture.homeTeam?.name || 'Home';
    const away = fixture.awayTeam?.name || 'Away';
    const hCode = fixture.homeTeam?.shortCode || home;
    const aCode = fixture.awayTeam?.shortCode || away;
    const stage = fixture.stage || `Week ${fixture.matchday || 1}`;
    const venue = formatVenueShort(fixture);

    const homeId = fixture.homeTeam?._id;
    const awayId = fixture.awayTeam?._id;

    const filter = {
      notifyKickoff: true,
      $or: [
        { allMatches: true },
        ...(homeId ? [{ team: homeId }] : []),
        ...(awayId ? [{ team: awayId }] : [])
      ]
    };

    return this.sendToSubscribers({
      title: `KICKOFF • ${hCode} vs ${aCode}`,
      body: `${home} vs ${away} is underway • ${stage} • ${venue}`,
      tag: `kickoff-${fixture._id}`,
      vibrate: [280, 100, 280],
      requireInteraction: true,
      url: `${APP_URL}/fixtures`,
      secondaryUrl: `${APP_URL}/table`,
      actions: [
        { action: 'open', title: 'Match Center' },
        { action: 'standings', title: 'Table' }
      ],
      data: { type: 'kickoff', fixtureId: String(fixture._id) }
    }, filter);
  }

  /**
   * 2. Goal Notification (includes jersey number & assist when provided)
   */
  async notifyGoal(fixture, { scoringTeam, player, assistPlayer, minute, isOwnGoal = false }) {
    if (!fixture) return;
    const teamShort = scoringTeam?.shortCode || scoringTeam?.name || 'Team';
    const basePlayerLabel = formatPlayerLabel(player, teamShort);
    const playerLabel = isOwnGoal && !basePlayerLabel.includes('(O.G.)')
      ? `${basePlayerLabel} (O.G.)`
      : basePlayerLabel;
    const assistText = !isOwnGoal && assistPlayer
      ? ` • Assist: ${formatPlayerLabel(assistPlayer, '')}`
      : '';
    const minText = minute !== undefined && minute !== null && minute !== '' ? `${minute}'` : 'Live';
    const stage = fixture.stage || `Week ${fixture.matchday || 1}`;

    const hCode = fixture.homeTeam?.shortCode || fixture.homeTeam?.name || 'Home';
    const aCode = fixture.awayTeam?.shortCode || fixture.awayTeam?.name || 'Away';
    const hScore = fixture.homeScore !== undefined ? fixture.homeScore : 0;
    const aScore = fixture.awayScore !== undefined ? fixture.awayScore : 0;

    const homeId = fixture.homeTeam?._id;
    const awayId = fixture.awayTeam?._id;

    const filter = {
      notifyGoals: true,
      $or: [
        { allMatches: true },
        ...(homeId ? [{ team: homeId }] : []),
        ...(awayId ? [{ team: awayId }] : [])
      ]
    };

    return this.sendToSubscribers({
      title: `GOAL! ${hCode} ${hScore} - ${aScore} ${aCode}`,
      body: `⚽ ${minText} ${playerLabel} (${teamShort})${assistText} • ${stage}`,
      tag: `goal-${fixture._id}-${minute || 'live'}-${hScore}-${aScore}`,
      vibrate: [300, 100, 300, 100, 450],
      requireInteraction: true,
      url: `${APP_URL}/fixtures`,
      secondaryUrl: `${APP_URL}/stats`,
      actions: [
        { action: 'open', title: 'View Match' },
        { action: 'stats', title: 'Top Scorers' }
      ],
      actionUrls: {
        open: `${APP_URL}/fixtures`,
        stats: `${APP_URL}/stats`
      },
      data: { type: isOwnGoal ? 'own_goal' : 'goal', fixtureId: String(fixture._id) }
    }, filter);
  }

  /**
   * 3. Substitution Notification
   */
  async notifySub(fixture, { team, playerIn, playerOut, minute }) {
    if (!fixture) return;
    const teamShort = team?.shortCode || team?.name || 'Club';
    const inLabel = formatPlayerLabel(playerIn, 'Substitute');
    const outLabel = formatPlayerLabel(playerOut, 'Player');
    const minText = minute !== undefined && minute !== null && minute !== '' ? `${minute}'` : 'Live';

    const homeId = fixture.homeTeam?._id;
    const awayId = fixture.awayTeam?._id;

    const filter = {
      notifySubs: true,
      $or: [
        { allMatches: true },
        ...(homeId ? [{ team: homeId }] : []),
        ...(awayId ? [{ team: awayId }] : [])
      ]
    };

    return this.sendToSubscribers({
      title: `SUB • ${teamShort} (${minText})`,
      body: `▲ IN: ${inLabel}  •  ▼ OUT: ${outLabel}`,
      tag: `sub-${fixture._id}-${minute || 'live'}-${playerIn?._id || Date.now()}`,
      vibrate: [120, 60, 120],
      requireInteraction: false,
      url: `${APP_URL}/fixtures`,
      secondaryUrl: `${APP_URL}/table`,
      actions: [
        { action: 'open', title: 'View Lineups' },
        { action: 'standings', title: 'Table' }
      ],
      data: { type: 'sub', fixtureId: String(fixture._id) }
    }, filter);
  }

  /**
   * 4. Cards Notification (Yellow / Red)
   */
  async notifyCard(fixture, { team, player, cardType, minute }) {
    if (!fixture) return;
    const isRed = cardType === 'RED_CARD' || cardType === 'RED';
    const teamShort = team?.shortCode || team?.name || 'Club';
    const playerLabel = formatPlayerLabel(player, 'Player');
    const minText = minute !== undefined && minute !== null && minute !== '' ? `${minute}'` : 'Live';

    const hCode = fixture.homeTeam?.shortCode || fixture.homeTeam?.name || 'Home';
    const aCode = fixture.awayTeam?.shortCode || fixture.awayTeam?.name || 'Away';
    const hScore = fixture.homeScore !== undefined ? fixture.homeScore : 0;
    const aScore = fixture.awayScore !== undefined ? fixture.awayScore : 0;

    const homeId = fixture.homeTeam?._id;
    const awayId = fixture.awayTeam?._id;

    const filter = {
      notifyCards: true,
      $or: [
        { allMatches: true },
        ...(homeId ? [{ team: homeId }] : []),
        ...(awayId ? [{ team: awayId }] : [])
      ]
    };

    return this.sendToSubscribers({
      title: `${isRed ? '🟥 RED CARD' : '🟨 YELLOW CARD'} • ${teamShort} (${minText})`,
      body: `${playerLabel} ${isRed ? 'sent off' : 'booked'} • ${hCode} ${hScore} - ${aScore} ${aCode}`,
      tag: `card-${fixture._id}-${minute || 'live'}-${player?._id || Date.now()}`,
      vibrate: isRed ? [300, 90, 300] : [140, 70, 140],
      requireInteraction: isRed,
      url: `${APP_URL}/fixtures`,
      secondaryUrl: `${APP_URL}/table`,
      actions: [
        { action: 'open', title: 'Match Center' },
        { action: 'standings', title: 'Table' }
      ],
      data: { type: isRed ? 'red_card' : 'yellow_card', fixtureId: String(fixture._id) }
    }, filter);
  }

  /**
   * 5. Full-Time Notification
   */
  async notifyFullTime(fixture) {
    if (!fixture) return;
    const hCode = fixture.homeTeam?.shortCode || fixture.homeTeam?.name || 'Home';
    const aCode = fixture.awayTeam?.shortCode || fixture.awayTeam?.name || 'Away';
    const hScore = fixture.homeScore !== undefined ? fixture.homeScore : 0;
    const aScore = fixture.awayScore !== undefined ? fixture.awayScore : 0;
    const stage = fixture.stage || `Week ${fixture.matchday || 1}`;

    const homeId = fixture.homeTeam?._id;
    const awayId = fixture.awayTeam?._id;

    const filter = {
      notifyFullTime: true,
      $or: [
        { allMatches: true },
        ...(homeId ? [{ team: homeId }] : []),
        ...(awayId ? [{ team: awayId }] : [])
      ]
    };

    return this.sendToSubscribers({
      title: `FULL-TIME • ${hCode} ${hScore} - ${aScore} ${aCode}`,
      body: `Final whistle (${stage}) • Tap for match stats & updated standings`,
      tag: `ft-${fixture._id}`,
      vibrate: [250, 90, 250],
      requireInteraction: true,
      url: `${APP_URL}/table`,
      secondaryUrl: `${APP_URL}/fixtures`,
      actions: [
        { action: 'open', title: 'Standings' },
        { action: 'fixtures', title: 'Match Stats' }
      ],
      actionUrls: {
        open: `${APP_URL}/table`,
        fixtures: `${APP_URL}/fixtures`
      },
      data: { type: 'full_time', fixtureId: String(fixture._id) }
    }, filter);
  }

  /**
   * Instant High-Priority Test / Welcome Notification for a Single Device
   */
  async sendDirectTest(subscription, customPayload = {}) {
    if (!subscription || !subscription.endpoint) throw new Error('Invalid subscription');
    const pushSubscription = {
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth
      }
    };

    const jsonPayload = buildNotificationPayload({
      title: customPayload.title || 'Skouted Youth League • Alerts Active',
      body: customPayload.body || 'Instant match alerts are on for kickoffs, goals, cards, subs & full-time results.',
      icon: customPayload.icon || DEFAULT_ICON,
      badge: customPayload.badge || DEFAULT_BADGE,
      image: customPayload.image,
      tag: customPayload.tag,
      vibrate: customPayload.vibrate || [300, 100, 300, 100, 450],
      renotify: true,
      requireInteraction: customPayload.requireInteraction !== false,
      url: customPayload.url || `${APP_URL}/fixtures`,
      secondaryUrl: customPayload.secondaryUrl || `${APP_URL}/table`,
      actions: customPayload.actions || DEFAULT_ACTIONS,
      actionUrls: customPayload.actionUrls,
      data: { type: 'test', ...(customPayload.data || {}) }
    });

    const pushOptions = buildPushOptions(customPayload, 3600);
    return webpush.sendNotification(pushSubscription, jsonPayload, pushOptions);
  }
}

module.exports = new PushNotificationService();
