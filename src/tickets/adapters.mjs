import { parseAvailability, parseSalesPeriod } from './sales.mjs';
import { matchingArtists } from './artists.mjs';
import { load } from 'cheerio/slim';
import { extractEvents, normalizeEvents, normalize } from './extract.mjs';

const text = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const date = value => {
  if (/[〜～]/.test(text(value)) || [...text(value).matchAll(/\d{4}[年/.-]\d{1,2}[月/.-]\d{1,2}/g)].length > 1) throw new Error('複数開催日の形式は個別公演への分割が必要です');
  const match = text(value).match(/(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})(?:日|\b)/);
  if (!match) throw new Error('開催日の HTML 形式を読み取れません');
  return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
};
const clock = (value, label) => text(value).match(new RegExp(`${label}(?:時刻|時間)?\\s*[:：]?\\s*([0-2]?\\d:[0-5]\\d)`))?.[1]?.padStart(5, '0') ?? null;
const instant = (day, time) => time ? `${day}T${time}:00+09:00` : day;
const definitions = ($, scope = '') => {
  const result = new Map();
  $(`${scope}${scope ? ' ' : ''}dt`).each((_, el) => {
    const label = text($(el).text());
    if (!result.has(label)) result.set(label, $(el).next('dd'));
  });
  return result;
};
const performerMatches = (value, config, pageUrl) => matchingArtists(value, value, '', config).length > 0 || config.officialHints?.some(hint => hint.url === pageUrl);
const price = value => {
  const match = text(value).match(/(?:[¥￥]\s*([\d,]+)|([\d,]+)\s*円)/);
  return match ? Number((match[1] ?? match[2]).replace(/,/g, '')) : /^(?:無料|FREE)$/i.test(text(value)) ? 0 : null;
};

// Only read the event's own description. Standalone artist/list entries and
// explicit performer headings count; prose mentions and cancelled entries do not.
function descriptionPerformers($, config, selector, extra = '') {
  const extraPage=load(`<div>${typeof extra==='string'?extra:''}</div>`);
  const detail = $(selector).clone().add(extraPage('div').first());
  detail.find('script, style, s, del, strike, aside, .pg-event__detail__morelink, .event-detail-other, [class*=recommend], [class*=Recommend], [class*=related]').remove();
  detail.find('br').replaceWith('\n');
  detail.find('p, div, li, dt, dd, h1, h2, h3, h4, h5, h6, section, article, table, tr, th, td').prepend('\n').append('\n');
  const aliases = [config.artist, ...(config.aliases ?? []), ...(config.targets ?? []).filter(target => ['unit', 'collaboration'].includes(target.kind)).flatMap(target => [target.name, ...(target.aliases ?? [])])].filter(Boolean).map(normalize);
  let excluded=false;
  return detail.text().normalize('NFKC').split(/\n/).flatMap(line => {
    const clean=line.trim().replace(/^[・●○◎■□◆◇★☆▶▷*→\s-]+/u,'');
    if(/^(?:過去|以前|前回|歴代|これまで)の?出演|^出演(?:履歴|キャンセル|辞退)|^(?:休演|欠席)(?:者|アーティスト)?|^(?:おすすめ|関連(?:公演|イベント))/.test(clean)){excluded=true;return [];}
    const positive=/^(?:[【\[〈<]\s*(?:出演(?:者|アーティスト)?|LINE\s*UP|ARTISTS?|ACTS?)\s*[】\]〉>]\s*[:：]?|(?:出演(?:者|アーティスト)?|LINE\s*UP|ARTISTS?|ACTS?)\s*(?:[:：]|$))\s*/i;
    if(positive.test(clean))excluded=false;
    if(excluded)return [];
    const listed=clean.replace(positive,'');
    return listed.split(/[,、/／|｜;；]/).map(value => value.trim().replace(/^\d{1,2}:\d{2}(?:\s*[〜~～–－-]\s*\d{1,2}:\d{2})?\s*/, '')).filter(value => {
      if (/出演(?:キャンセル|辞退|中止|なし|無し)|出演し(?:ません|ない)|出演は(?:ありません|ございません)|不出演|休演|欠席|過去の?出演|出演履歴/.test(value)) return false;
      const key = normalize(value);
      return aliases.some(alias => key === alias || key.startsWith(`${alias}(`) || key.startsWith(`${alias}【`)) || matchingArtists('', value, '', config).some(artist => artist.kind === 'member');
    });
  }).join('\n');
}

function tiget($, pageUrl, source, config) {
  const title = text($('.pg-event__header__title').text());
  if (!title) throw new Error('TIGET の公演情報欄が見つかりません');
  const fields = definitions($);
  const performers = [fields.get('出演者')?.text() ?? '', descriptionPerformers($, config, '.pg-event__detail__description')].filter(Boolean).join('\n');
  if (!performerMatches(`${title} ${performers}`, config, pageUrl)) return [];
  const day = date(fields.get('開催日')?.text());
  const venueNode = fields.get('会場');
  const venue = text(venueNode?.find('a').first().text() || venueNode?.text());
  const groups = new Map();
  $('dd.pg-event__detail__ticket').each((_, el) => {
    const node = $(el);
    // Current TIGET puts '13:00開場 / 13:15開演' directly in the ticket
    // description; legacy pages use '開場 13:00' in the preceding heading.
    const direct = node.clone();
    direct.children().remove();
    const timing = `${node.prev('dt').text()} ${direct.text()}`;
    const ticketClock = label => clock(timing,label) ?? text(timing).match(new RegExp(`([0-2]?\\d:[0-5]\\d)\\s*${label}`))?.[1]?.padStart(5,'0') ?? null;
    const start = ticketClock('開演');
    const doors = ticketClock('開場');
    const key = `${start ?? 'unknown'}|${doors ?? 'unknown'}`;
    if (!groups.has(key)) groups.set(key, { name: title, startDate: instant(day, start), doorTime: doors, location: { name: venue }, performer: { name: performers }, offers: [] });
    const label = text(node.find('h6').text()).replace(/^●(?:予約|販売|電子チケット)/, '').replace(/^●/, '').replace(/^\((.*)\)$/, '$1');
    node.children('p').each((_, p) => {
      const line = text($(p).text());
      const kind = line.match(/^((?:抽選)?(?:前売券|当日券))\s*[:：]?/)?.[1];
      if (!kind && !/^料金\s*[:：]?/.test(line)) return;
      const amount = $(p).clone();
      amount.find('span').remove();
      groups.get(key).offers.push({ name: kind ? `${label} / ${kind}` : label || 'チケット', ...parseSalesPeriod(node.text()), availability: parseAvailability(node.find('button, [class*=status]').text()), price: price(amount.text()), priceCurrency: 'JPY', url: pageUrl, note: text($(p).find('span').text()) || undefined });
    });
  });
  if (!groups.size) throw new Error('TIGET の券種・開場／開演欄を読み取れません');
  return normalizeEvents([...groups.values()], pageUrl, source, config);
}

// A date range has no single venue or time. TicketDive links ticket types
// to individual stages by ID, independently of the order of the sales blocks.
function ticketdiveStages($, title, pageUrl, source, config) {
  let detail;
  try {
    const packed = JSON.parse($('#__NEXT_DATA__').text()).props.pageProps.__superjsonProps;
    detail = (typeof packed === 'string' ? JSON.parse(packed) : packed).json.eventDetail;
  } catch { /* Report incomplete schedules as a retrieval failure below. */ }
  if (!Array.isArray(detail?.stages) || detail.stages.length < 2) {
    throw new Error('TicketDive の複数公演の日程を読み取れません');
  }
  const events = detail.stages.map(stage => {
    if (!stage.id || !stage.startStage || !stage.venue?.name || !stage.artists?.length) {
      throw new Error('TicketDive の個別公演情報が不足しています');
    }
    const offers = (detail.ticketInfoList ?? []).flatMap(sale =>
      (sale.ticketTypes ?? []).filter(ticket => ticket.stageIds?.includes(stage.id)).map(ticket => ({
        name: ticket.name, price: ticket.price, note: ticket.detail,
        salesStartAt: sale.startApply, salesEndAt: sale.endApply,
      }))
    );
    return {
      name: [title, stage.stageName].filter(Boolean).join(' '),
      startDate: stage.startStage, doorTime: stage.openVenue, location: stage.venue,
      performer: stage.artists, offers,
      notes: offers.length ? [] : ['券種の料金は購入先で確認してください。'],
    };
  });
  return normalizeEvents(events, pageUrl, source, config);
}

function ticketdive($, pageUrl, source, config) {
  const title = text($('[class*="EventInfoUnit_name__"]').first().text());
  if (!title) throw new Error('TicketDive の公演情報欄が見つかりません');
  const fields = new Map();
  $('[class*="EventInfoUnit_detailContainer__"] span').each((_, el) => {
    const label = text($(el).text());
    if (['公演日時', '会場', '出演'].includes(label)) fields.set(label, $(el).next('span').text());
  });
  const performers=[fields.get('出演') ?? '',descriptionPerformers($,config,'[class*="EventDetailUnit_detail__"]')].filter(Boolean).join('\n');
  if (!performerMatches(`${title} ${performers}`, config, pageUrl)) return [];
  if (/[〜~]/.test(text(fields.get('公演日時')))) return ticketdiveStages($, title, pageUrl, source, config);
  const day = date(fields.get('公演日時'));
  const timing = fields.get('公演日時');
  const start = clock(timing, '開演');
  const doors = clock(timing, '開場');
  const detail = $('[class*="EventDetailUnit_detail__"]').first();
  const detailText = detail.text().normalize('NFKC');
  const detailedVenue = detailText.match(/(?:^|\n)\s*会\s*場\s*[:：]\s*([^\n]+)/)?.[1]?.trim();
  const notes = [];
  const detailStart = clock(detailText, '開演');
  const detailDoors = clock(detailText, '開場');
  if ((detailStart && start && detailStart !== start) || (detailDoors && doors && detailDoors !== doors)) {
    notes.push(`概要と詳細で時間が異なります。概要: 開場 ${doors ?? '不明'} / 開演 ${start ?? '不明'}。詳細: 開場 ${detailDoors ?? '不明'} / 開演 ${detailStart ?? '不明'}。購入先で確認してください。`);
  }
  const offers = [];
  $('[class*="TicketTypeCard_ticketTypeContainer__"]').each((_, el) => {
    const card = $(el);
    const row = card.children('div').first();
    const label = text(row.children('span').first().text());
    const amount = price(row.children('span').last().text());
    if (!label || amount === null) throw new Error('TicketDive の券種または料金を読み取れません');
    offers.push({ name: label, ...parseSalesPeriod(card.text()), availability: parseAvailability(card.find('button, [class*=status], [class*=Status]').text()), price: amount, priceCurrency: 'JPY', url: pageUrl, note: text(card.children('span').text()) || undefined });
  });
  if (!offers.length) notes.push('券種の料金が HTML に見つかりません。購入先で確認してください。');
  return normalizeEvents([{ name: title, startDate: instant(day, start), doorTime: doors, location: { name: detailedVenue || fields.get('会場') }, performer: { name: performers }, offers, notes }], pageUrl, source, config);
}

function livepocket($, pageUrl, source, config) {
  const fields = definitions($, '.event-detail-info');
  const title = text($('.event-detail h1').first().text());
  if (!title) throw new Error('LivePocket の公演情報欄が見つかりません');
  const performers = [fields.get('出演者')?.text() ?? '',descriptionPerformers($,config,'.event-detail .event-detail-toggle__text, .event-detail .event-detail-description, .event-detail .event-detail__description')].filter(Boolean).join('\n');
  if (!performerMatches(`${title} ${performers}`, config, pageUrl)) return [];
  const day = date(fields.get('開催日')?.text());
  const timing = fields.get('時間')?.text();
  const venueNode = fields.get('会場');
  const address = text(venueNode?.children('span').text());
  const venue = text(venueNode?.clone().children().remove().end().text()).replace(/\s*\([^()]*県?\)$/, '').trim();
  const offers = [];
  $('.event-detail-ticket-card').each((_, el) => {
    const card = $(el);
    const label = text(card.find('.event-detail-ticket-card__title').text());
    const amount = price(card.find('.event-detail-ticket-card__price').text());
    const status = text(card.find('.event-detail-ticket-card__status').text());
    if (!label || amount === null) throw new Error('LivePocket の券種または料金を読み取れません');
    offers.push({ name: label, price: amount, priceCurrency: 'JPY', url: pageUrl, ...parseSalesPeriod(card.closest('.event-detail-ticket__item').text()), availability: parseAvailability(status) });
  });
  return normalizeEvents([{ name: title, startDate: instant(day, clock(timing, '開演')), doorTime: clock(timing, '開場'), location: { name: venue, address }, performer: { name: performers }, offers }], pageUrl, source, config);
}

function eplus($, pageUrl, source, config) {
  const events = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try { const value = JSON.parse($(el).text()); if (value['@type'] === 'Event') events.push(value); } catch { /* 有効な Event の有無は後で検証 */ }
  });
  if (!events.length || !$('.section--s4-detail').length) throw new Error('イープラスの公演詳細形式を読み取れません');
  if (events.length > 1) throw new Error('イープラスの複数公演形式は個別日時の検証が必要です');
  const performers = definitions($, '.ticket-detail__content').get('出演')?.text() ?? '';
  const detailed=descriptionPerformers($,config,'.section--s4-detail .ticket-detail__content',events[0].description);
  const timing = $('.block-ticket-article__time').first().text();
  return normalizeEvents(events.map(event => ({
    ...event, description: detailed, performer: { name: [performers,detailed].filter(Boolean).join('\n') }, doorTime: clock(timing, '開場'),
    notes: event.offers?.length ? [] : ['公開公演ページに券種の料金がありません。購入先で確認してください。'],
  })), pageUrl, source, config);
}

export function extractSiteEvents(html, pageUrl, source, config) {
  if (!source.adapter) return extractEvents(html, pageUrl, source, config);
  const adapter = { tiget, ticketdive, livepocket, eplus }[source.adapter];
  if (!adapter) throw new Error(`${source.name} の公演詳細アダプターは未検証です`);
  return adapter(load(html), pageUrl, source, config);
}
