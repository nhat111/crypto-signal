import { Telegraf } from 'telegraf';
import { createLogger, loadConfig, type Logger, formatBaselineReport, resolveBuildInfo } from '@crypto-signal/shared';
import { ApiClient, ApiError } from './apiClient.js';
import {
  buildHelpText,
  escapeHtml,
  formatGemList,
  formatFlow,
  formatHeatmap,
  formatJournal,
  formatOverview,
  formatSignalList,
  formatSymbolDetail,
  formatTradeClosed,
  formatTradeOpened,
  formatWatchConfirmation,
  formatWatchList,
  formatRiskProfile,
  formatSetups,
  formatStoredDigest,
  formatTrends,
  riskProfileOf,
  formatTradeStop,
} from './formatting.js';
import { coinArg, formatCoinDetail, formatCoins } from './coinsFormat.js';
import { botBuildLine } from './botBuildLine.js';
import { launchWithHandover } from './launchWithHandover.js';
import { retryOn429 } from './retryAfter.js';
import { parseSignalsArg, resolveSignalsScope } from './signalsScope.js';
import { parseTimeframeArg, type TimeframeChoice } from './timeframeArg.js';
import { parseRiskArgs } from './riskArgs.js';
import { parseTradeArgs } from './tradeArgs.js';
import { formatAirdrops, formatFarmLogged, formatFarms, parseFarmArgs } from './airdrop.js';
import { formatFlywheel, formatSectors } from './sectorsFormat.js';
import { formatBreakouts } from './breakoutsFormat.js';
import { formatLookup } from './lookupFormat.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger('telegram', config.logLevel);
  // Read once at boot, not per reply: startedAt is meant to be the process
  // start, and re-reading it would make every /status say "vừa xong".
  const build = resolveBuildInfo();

  if (!config.telegramBotToken) {
    logger.warn('TELEGRAM_BOT_TOKEN not set — telegram bot will not start. This is fine for local dev without a bot.');
    return;
  }

  const api = new ApiClient(config.apiBaseUrl, config.apiAccessKey);
  const bot = new Telegraf(config.telegramBotToken, { telegram: { apiRoot: config.telegramApiRoot } });

  // Telegraf needs every command registered before launch, so the symbol
  // list is read once here from the API (which reads it from the database,
  // where the collector registered it). Adding a symbol therefore only
  // needs the worker's config changed — but the bot must be restarted to
  // pick up the new /command.
  const symbols = await fetchSymbolsWithRetry(api, logger);

  bot.use(async (ctx, next) => {
    if (ctx.chat) {
      try {
        await api.registerUser(String(ctx.chat.id), 'username' in ctx.chat ? ctx.chat.username : undefined);
      } catch (err) {
        logger.warn({ err }, 'failed to register bot user (non-fatal)');
      }
    }
    await next();
  });

  const timeframeFrom = (ctx: { message?: { text?: string } }): TimeframeChoice =>
    parseTimeframeArg(ctx.message?.text, config.timeframes, config.telegramDefaultTimeframe);

  const helpText = buildHelpText(symbols);

  bot.command('start', async (ctx) => {
    await ctx.reply(`Welcome. ${helpText}`, { parse_mode: 'HTML' });
  });

  bot.command('help', async (ctx) => {
    await ctx.reply(helpText, { parse_mode: 'HTML' });
  });

  /**
   * The chat's own id, which is needed to arm health alerts
   * (TELEGRAM_ALERT_CHAT_IDS) and is otherwise surprisingly hard to get.
   *
   * The usual answers do not work here. `getUpdates` returns nothing while
   * this bot is running, because long polling has already consumed the
   * update. Reading `bot_users` needs a SQL console, which is exactly what
   * the operator does not have on a phone at the moment something is
   * broken. A stranger's userinfo bot gives a *user* id, which silently
   * differs from the chat id in a group — the one case where getting it
   * wrong means the alerts go nowhere and nobody finds out.
   *
   * So the bot answers the question about itself.
   */
  bot.command('id', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const isGroup = ctx.chat.type !== 'private';
    await ctx.reply(
      [
        `<b>Chat ID:</b> <code>${chatId}</code>`,
        '',
        isGroup
          ? 'Đây là id của <b>nhóm này</b> (số âm là bình thường). Muốn nhận cảnh báo ở đây thì dùng đúng số này, không phải id cá nhân.'
          : 'Đây là id chat riêng giữa bro và bot.',
        '',
        'Đặt vào biến <code>TELEGRAM_ALERT_CHAT_IDS</code> của service <b>worker</b> để bật cảnh báo sự cố hệ thống. Nhiều kênh thì ngăn cách bằng dấu phẩy.',
      ].join('\n'),
      { parse_mode: 'HTML' },
    );
  });

  bot.command('status', async (ctx) => {
    try {
      const picked = timeframeFrom(ctx);
      if ('error' in picked) {
        await ctx.reply(picked.error);
        return;
      }
      const overview = await api.getOverview();
      // The bot's own build travels with the answer: it is the one service
      // the web status page cannot see, and a reply that looks out of date
      // is exactly when somebody needs to know which half is stale.
      await ctx.reply(`${formatOverview(overview.rows, picked.timeframe)}\n\n<i>${botBuildLine(build)}</i>`, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      logger.error({ err }, '/status failed');
      await ctx.reply('Could not load market status right now — try again shortly.');
    }
  });

  bot.command('market', async (ctx) => {
    try {
      const overview = await api.getOverview();
      await ctx.reply(formatHeatmap(overview.rows, overview.symbols, overview.timeframes), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/market failed');
      await ctx.reply('Could not load market heatmap right now — try again shortly.');
    }
  });

  for (const symbol of symbols) {
    const command = commandNameFor(symbol);
    bot.command(command, async (ctx) => {
      try {
        const picked = timeframeFrom(ctx);
        if ('error' in picked) {
          await ctx.reply(picked.error);
          return;
        }
        const detail = await api.getSymbol(symbol, picked.timeframe);
        if (!detail.latest) {
          await ctx.reply(`No data yet for ${symbol} — the collector may still be warming up.`);
          return;
        }
        await ctx.reply(formatSymbolDetail(detail.latest, detail.signals, detail.priceLevels), { parse_mode: 'HTML' });
      } catch (err) {
        logger.error({ err, symbol }, `/${command} failed`);
        await ctx.reply(`Could not load ${symbol} right now — try again shortly.`);
      }
    });
  }

  bot.command('signals', async (ctx) => {
    const scope = parseSignalsArg(ctx.message?.text, config.timeframes);
    if ('error' in scope) {
      await ctx.reply(scope.error);
      return;
    }
    try {
      // The armed set only matters for the default scope, so an explicit
      // request does not pay for a second HTTP call.
      const armed = scope.kind === 'armed' ? await api.getArmedTimeframes() : null;
      const resolved = resolveSignalsScope(scope, armed);
      const { signals } = await api.getSignals(10, resolved.timeframes);
      await ctx.reply(`${formatSignalList(signals)}\n\n<i>${escapeHtml(resolved.note)}</i>`, { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/signals failed');
      await ctx.reply('Could not load recent signals right now — try again shortly.');
    }
  });

  /**
   * On-demand analysis of anything, not just what the collector tracks.
   *
   * Each call costs somebody else's API request, so there is no polling
   * and no prefetch — it runs when a person asks.
   */
  bot.command('lookup', async (ctx) => {
    const q = ctx.message.text.split(/\s+/).slice(1).join(' ').trim();
    if (q === '') {
      await ctx.reply('Usage: /lookup BTC · /lookup ETHUSDT · /lookup <contract address>');
      return;
    }
    try {
      const res = await api.lookup(q, config.telegramDefaultTimeframe);
      if (!res.ok) {
        await ctx.reply(res.reason);
        return;
      }
      await ctx.reply(formatLookup(res.data, config.webBaseUrl), { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (err) {
      logger.error({ err, q }, '/lookup failed');
      await ctx.reply('Could not run that lookup right now — try again shortly.');
    }
  });

  bot.command('gems', async (ctx) => {
    try {
      const { gems } = await api.getGems(10);
      await ctx.reply(formatGemList(gems), { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (err) {
      logger.error({ err }, '/gems failed');
      await ctx.reply('Could not load small-cap candidates right now — try again shortly.');
    }
  });

  /**
   * The same verdict the worker pushes on its own, on demand.
   *
   * It shares the worker's formatter rather than writing its own, so
   * "what the bot said when I asked" and "what arrived unprompted" cannot
   * drift apart — and asking before the data is ready gives the honest
   * count instead of a percentage.
   */
  bot.command('baseline', async (ctx) => {
    try {
      const performance = await api.getGemPerformance('7d');
      await ctx.reply(formatBaselineReport(performance).join('\n'), {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    } catch (err) {
      logger.error({ err }, '/baseline failed');
      await ctx.reply('Could not read the scanner baseline right now — try again shortly.');
    }
  });

  bot.command('watch', async (ctx) => {
    const chatId = String(ctx.chat.id);
    // Sent as typed: a contract address is the only identifier that always
    // works — a ticker can be Chinese characters or emoji, which a phone
    // keyboard will not reproduce — and upper-casing would destroy a
    // base58 Solana address.
    const symbol = ctx.message.text.split(/\s+/)[1];
    if (!symbol) {
      await ctx.reply('Usage: /watch TICKER or CONTRACT_ADDRESS — e.g. /watch DINGER, or paste the address for a token whose ticker you cannot type.');
      return;
    }
    try {
      const { watch } = await api.watchGem(chatId, symbol);
      await ctx.reply(formatWatchConfirmation(watch), { parse_mode: 'HTML' });
    } catch (err) {
      if (err instanceof ApiError) {
        await ctx.reply(err.message);
        return;
      }
      logger.error({ err, symbol }, '/watch failed');
      await ctx.reply('Could not start watching that right now — try again shortly.');
    }
  });

  bot.command('watches', async (ctx) => {
    const chatId = String(ctx.chat.id);
    try {
      const { watches } = await api.getWatches(chatId);
      await ctx.reply(formatWatchList(watches), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/watches failed');
      await ctx.reply('Could not load your watches right now — try again shortly.');
    }
  });

  bot.command('unwatch', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const symbol = ctx.message.text.split(' ')[1]?.toUpperCase();
    if (!symbol) {
      await ctx.reply('Usage: /unwatch SYMBOL');
      return;
    }
    try {
      const { watches } = await api.getWatches(chatId);
      const match = watches.find((w) => w.symbol.toUpperCase() === symbol);
      if (!match) {
        await ctx.reply(`No active watch for ${symbol}.`);
        return;
      }
      await api.unwatch(chatId, match.id);
      await ctx.reply(`Stopped watching ${symbol}.`);
    } catch (err) {
      logger.error({ err, symbol }, '/unwatch failed');
      await ctx.reply('Could not unwatch that right now — try again shortly.');
    }
  });

  bot.command('trade', async (ctx) => {
    const chatId = String(ctx.chat.id);
    // Symbol is sent as typed: the API decides casing, because a contract
    // address is case-sensitive on Solana and upper-casing it stores a
    // different token.
    const parsed = parseTradeArgs(ctx.message.text);
    if (!parsed.ok) {
      await ctx.reply(
        (parsed.reason === 'stop' ? 'Không đọc được giá stop sau "sl".\n\n' : '') +
          'Usage: /trade SYMBOL spot|long|short ENTRY [SIZE] [sl STOP] [NGUỒN] [| LÝ DO]\n' +
          'e.g. /trade BTCUSDT spot 78000 0.1 sl 75000\n' +
          '     /trade SOLUSDT spot 150 2 sl 140 @CryptoCred | hồi về hỗ trợ 1D',
      );
      return;
    }
    const { symbol, side, entryPrice, size, stopPrice, source, thesis } = parsed.args;
    // Said before the API's English refusal would be: the stop on the wrong
    // side is the one mistake here that reads as a typo of the side.
    if (stopPrice !== null && (side === 'short' ? stopPrice <= entryPrice : stopPrice >= entryPrice)) {
      await ctx.reply(side === 'short' ? 'Stop của lệnh short phải cao hơn giá vào.' : 'Stop phải thấp hơn giá vào (lệnh spot/long).');
      return;
    }

    try {
      const [{ trade }, settings] = await Promise.all([
        api.openTrade(chatId, symbol, side, entryPrice, size, source, thesis, stopPrice),
        // The /risk check is extra: a failed settings read still logs the trade.
        api.getSettings(chatId).then((r) => r.settings, () => undefined),
      ]);
      await ctx.reply(formatTradeOpened(trade, riskProfileOf(settings)), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err, symbol }, '/trade failed');
      await ctx.reply('Could not log that trade right now — try again shortly.');
    }
  });

  bot.command('setups', async (ctx) => {
    try {
      // The size is extra: a failed settings read still answers with the setups.
      const [{ setups }, settings] = await Promise.all([
        api.getSetups(10),
        api.getSettings(String(ctx.chat.id)).then((r) => r.settings, () => undefined),
      ]);
      await ctx.reply(formatSetups(setups, riskProfileOf(settings)), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/setups failed');
      await ctx.reply('Không đọc được setup lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('breakouts', async (ctx) => {
    try {
      // The size is extra, as on /setups: a failed settings read still answers with the list.
      const [data, settings] = await Promise.all([
        api.getBreakouts(10),
        api.getSettings(String(ctx.chat.id)).then((r) => r.settings, () => undefined),
      ]);
      await ctx.reply(formatBreakouts(data, riskProfileOf(settings)), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/breakouts failed');
      await ctx.reply('Không đọc được danh sách phá đỉnh lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('trend', async (ctx) => {
    try {
      const { trends } = await api.getTrend();
      await ctx.reply(formatTrends(trends), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/trend failed');
      await ctx.reply('Không đọc được xu hướng lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('coins', async (ctx) => {
    try {
      const data = await api.getCoins();
      const symbol = coinArg(ctx.message.text);
      await ctx.reply(symbol ? formatCoinDetail(data, symbol) : formatCoins(data), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/coins failed');
      await ctx.reply('Không đọc được dữ liệu top coin lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('close', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const parts = ctx.message.text.split(/\s+/).slice(1);
    // Same reason as /trade: the API normalises, and it normalises the
    // lookup the same way, so "/close btcusdt" still finds BTCUSDT.
    const symbol = parts[0];
    const exitPrice = parts[1] !== undefined ? Number(parts[1]) : NaN;

    if (!symbol || !Number.isFinite(exitPrice)) {
      await ctx.reply('Usage: /close SYMBOL EXIT_PRICE\ne.g. /close BTCUSDT 79200');
      return;
    }

    try {
      const open = await api.getOpenTrade(chatId, symbol);
      if (!open) {
        await ctx.reply(`No open trade for ${symbol}. Use /journal to see what's logged.`);
        return;
      }
      const { trade } = await api.closeTrade(open.id, exitPrice);
      await ctx.reply(formatTradeClosed(trade), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err, symbol }, '/close failed');
      await ctx.reply('Could not close that trade right now — try again shortly.');
    }
  });

  bot.command('stop', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const parts = ctx.message.text.split(/\s+/).slice(1);
    const symbol = parts[0];
    const raw = parts[1];
    const clear = raw?.toLowerCase() === 'off';
    const stopPrice = raw === undefined || clear ? null : Number(raw.replace(',', '.'));
    if (!symbol || raw === undefined || (!clear && !(Number.isFinite(stopPrice) && (stopPrice as number) > 0))) {
      await ctx.reply('Usage: /stop SYMBOL GIÁ — đặt hoặc dời stop cho lệnh đang mở\n/stop SYMBOL off — bỏ stop\ne.g. /stop SOLUSDT 140');
      return;
    }
    try {
      // Tickers are stored upper-cased, addresses as typed (normalizeTradeSymbol).
      const open = await api.getOpenTrade(chatId, /^[A-Za-z0-9]{1,12}$/.test(symbol) ? symbol.toUpperCase() : symbol);
      if (!open) {
        await ctx.reply(`Không có lệnh ${symbol} đang mở. Xem /journal.`);
        return;
      }
      if (stopPrice !== null && (open.side === 'short' ? stopPrice <= open.entryPrice : stopPrice >= open.entryPrice)) {
        await ctx.reply(open.side === 'short' ? 'Stop của lệnh short phải cao hơn giá vào.' : 'Stop phải thấp hơn giá vào (lệnh spot/long).');
        return;
      }
      const [{ trade }, settings] = await Promise.all([
        api.setStop(open.id, stopPrice),
        api.getSettings(chatId).then((r) => r.settings, () => undefined),
      ]);
      const moved = open.stopPrice !== null && open.stopPrice !== undefined && stopPrice !== null;
      // Moving a stop further from the entry is the one change that turns a
      // known loss into an open-ended one; it is allowed, and said.
      const widened = moved && Math.abs(open.entryPrice - (stopPrice as number)) > Math.abs(open.entryPrice - (open.stopPrice as number));
      const head = stopPrice === null ? `Đã bỏ stop cho <b>${trade.symbol}</b>.` : `${moved ? 'Đã dời' : 'Đã đặt'} stop cho <b>${trade.symbol}</b>.`;
      await ctx.reply(
        [head, ...formatTradeStop(trade, riskProfileOf(settings)), ...(widened ? ['⚠️ Stop vừa dời xa giá vào hơn: mức lỗ tối đa đã tăng so với kế hoạch ban đầu.'] : [])].join('\n'),
        { parse_mode: 'HTML' },
      );
    } catch (err) {
      logger.error({ err, symbol }, '/stop failed');
      await ctx.reply('Không cập nhật được stop lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('journal', async (ctx) => {
    const chatId = String(ctx.chat.id);
    try {
      const [{ trades }, { summary }] = await Promise.all([api.getTrades(chatId, 20), api.getTradeSummary(chatId)]);
      await ctx.reply(formatJournal(trades, summary), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/journal failed');
      await ctx.reply('Could not load your journal right now — try again shortly.');
    }
  });

  bot.command('digest', async (ctx) => {
    try {
      const { digest } = await api.getDigest(String(ctx.chat.id));
      await ctx.reply(formatStoredDigest(digest), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/digest failed');
      await ctx.reply('Không đọc được báo cáo lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('risk', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const args = parseRiskArgs(ctx.message.text);
    if (args.kind === 'error') {
      await ctx.reply(args.message);
      return;
    }
    try {
      const { settings } =
        args.kind === 'show'
          ? await api.getSettings(chatId)
          : args.kind === 'clear'
            ? await api.setRiskProfile(chatId, null)
            : await api.setRiskProfile(chatId, args.accountUsd, args.riskPct ?? undefined);
      await ctx.reply(formatRiskProfile(riskProfileOf(settings)), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/risk failed');
      await ctx.reply('Không lưu được cài đặt cỡ lệnh lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('sectors', async (ctx) => {
    try {
      await ctx.reply(formatSectors(await api.getSectors(), config.webBaseUrl), { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (err) {
      logger.error({ err }, '/sectors failed');
      await ctx.reply('Không tải được dòng tiền theo mảng lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('flywheel', async (ctx) => {
    try {
      await ctx.reply(formatFlywheel(await api.getFlywheel(), config.webBaseUrl), { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (err) {
      logger.error({ err }, '/flywheel failed');
      await ctx.reply('Không tải được danh sách flywheel lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('airdrops', async (ctx) => {
    try {
      const data = await api.getAirdrops();
      await ctx.reply(formatAirdrops(data, config.webBaseUrl), { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (err) {
      logger.error({ err }, '/airdrops failed');
      await ctx.reply('Không tải được danh sách airdrop lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('farm', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const args = parseFarmArgs(ctx.message.text);
    if (args.kind === 'error') {
      await ctx.reply(args.message);
      return;
    }
    try {
      if (args.kind === 'list') {
        const { farms } = await api.getFarms(chatId);
        await ctx.reply(formatFarms(farms), { parse_mode: 'HTML' });
        return;
      }
      const { farm } = await api.logFarm(chatId, args.name, args.costUsd, args.note);
      await ctx.reply(formatFarmLogged(farm, args.costUsd), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/farm failed');
      await ctx.reply(err instanceof ApiError ? err.message : 'Không ghi được lúc này — thử lại sau ít phút.');
    }
  });

  bot.command('flow', async (ctx) => {
    try {
      const { stablecoin } = await api.getFlow();
      await ctx.reply(formatFlow(stablecoin), { parse_mode: 'HTML' });
    } catch (err) {
      logger.error({ err }, '/flow failed');
      await ctx.reply('Could not load flow data right now — try again shortly.');
    }
  });

  bot.command('alerts', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const arg = ctx.message.text.split(' ')[1]?.toLowerCase();
    try {
      if (arg === 'on' || arg === 'off') {
        const { settings } = await api.setAlertsEnabled(chatId, arg === 'on');
        await ctx.reply(`Alerts ${settings.alertsEnabled ? 'enabled' : 'disabled'} for this chat.`);
        return;
      }
      const { settings } = await api.getSettings(chatId);
      await ctx.reply(
        `Alerts are currently ${settings.alertsEnabled ? 'ON' : 'OFF'} for this chat.\nUse /alerts on or /alerts off to change.\nSymbols: ${settings.symbols.length === 0 ? 'all tracked symbols' : settings.symbols.join(', ')}\nMin severity: ${settings.minSeverity}`,
      );
    } catch (err) {
      logger.error({ err }, '/alerts failed');
      await ctx.reply('Could not read alert settings right now — try again shortly.');
    }
  });

  // Populates Telegram's own command menu so /hype (and any future symbol)
  // is discoverable without reading /help.
  //
  // Every entry a command handler answers belongs here. A command missing
  // from this list still works when typed, which is what makes the gap
  // easy to miss: it is simply invisible to anyone navigating by the Menu
  // button, and that is most people.
  await retryOn429({
    logger,
    attempt: async () => {
      await bot.telegram.setMyCommands([
        { command: 'digest', description: 'Báo cáo sáng nay + lệnh đang giữ' },
        { command: 'status', description: `Sức khỏe thị trường (mặc định ${config.telegramDefaultTimeframe})` },
        { command: 'trend', description: 'Xu hướng 1D: tăng / giảm / đi ngang' },
        { command: 'setups', description: 'Setup 4H: vào / cắt lỗ / chốt lời' },
        { command: 'breakouts', description: 'Phá đỉnh 20 ngày (spot), khi BTC tăng' },
        { command: 'coins', description: 'Top coin: mạnh/yếu so với BTC, ai kéo giá' },
        { command: 'market', description: 'Heatmap across timeframes' },
        ...symbols.map((symbol) => ({ command: commandNameFor(symbol), description: `${symbol} detail` })),
        { command: 'signals', description: 'Tín hiệu gần đây (mặc định: khung bot bắn alert)' },
        { command: 'gems', description: 'Small-cap candidates' },
        { command: 'baseline', description: 'Scanner có thắng đám nó loại không?' },
        { command: 'lookup', description: 'Analyse a ticker or contract address' },
        { command: 'watch', description: 'Track a position, get a sell alert' },
        { command: 'watches', description: 'List your active watches' },
        { command: 'unwatch', description: 'Stop tracking a position' },
        { command: 'trade', description: 'Log a trade you took' },
        { command: 'close', description: 'Close a logged trade' },
        { command: 'stop', description: 'Đặt/dời stop cho lệnh đang mở' },
        { command: 'journal', description: 'Your trade log + P&L summary' },
        { command: 'risk', description: 'Vốn + % rủi ro: tính cỡ lệnh cho setup' },
        { command: 'sectors', description: 'Dòng tiền theo mảng: mảng nào đang thắng BTC' },
        { command: 'flywheel', description: 'Dự án dùng doanh thu mua lại / đốt / chia cho holder' },
        { command: 'airdrops', description: 'Dự án chưa có token để nghiên cứu airdrop' },
        { command: 'farm', description: 'Ghi / xem việc farm airdrop + chi phí' },
        { command: 'flow', description: 'Stablecoin supply / macro flow' },
        { command: 'alerts', description: 'Toggle alerts for this chat' },
        { command: 'id', description: 'Chat ID của chat này (để bật cảnh báo)' },
        { command: 'help', description: 'Show help' },
      ]);
    },
  });

  // Registered BEFORE launch, which is the whole point: with long polling
  // Telegraf's launch() resolves only once polling STOPS, so anything
  // after it never runs. These two lines sat below it and were therefore
  // never installed — the process took SIGTERM with no handler, died
  // without closing its getUpdates, and the container replacing it was met
  // with a 409 and gave up. The deploy then reported Active while the old
  // build kept answering.
  //
  // stop() throws if the bot is not running, and a shutdown that throws on
  // the way out is how a container gets killed instead of exiting.
  const stop = (signal: 'SIGINT' | 'SIGTERM') => {
    try {
      bot.stop(signal);
    } catch (err) {
      logger.warn({ err, signal }, 'bot was not running at shutdown');
    }
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  logger.info({ symbols }, 'telegram bot starting');
  await launchWithHandover({ launch: () => bot.launch(), logger });
}

/** "BTCUSDT" -> "btc". Telegram commands are lowercase and can't contain most punctuation. */
function commandNameFor(symbol: string): string {
  const base = symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
  return base.toLowerCase().replace(/[^a-z0-9_]/g, '');
}

const SYMBOL_FETCH_ATTEMPTS = 5;

/**
 * The API may still be booting when this service starts (both deploy at
 * once), so retry briefly rather than starting a bot with no symbol
 * commands at all. Falls back to whatever this service has configured
 * locally — better a partial bot than none.
 */
async function fetchSymbolsWithRetry(api: ApiClient, logger: Logger): Promise<string[]> {
  for (let attempt = 1; attempt <= SYMBOL_FETCH_ATTEMPTS; attempt += 1) {
    try {
      const overview = await api.getOverview();
      if (overview.symbols.length > 0) return overview.symbols;
      logger.warn({ attempt }, 'API returned an empty symbol list');
    } catch (err) {
      logger.warn({ err, attempt }, 'could not fetch symbol list from API');
    }
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
  }

  const fallback = [...loadConfig().symbols, ...loadConfig().futuresOnlySymbols];
  logger.error({ fallback }, 'giving up on the API symbol list, falling back to local config');
  return fallback;
}

main().catch((err) => {
  console.error('telegram bot failed to start', err);
  process.exit(1);
});
