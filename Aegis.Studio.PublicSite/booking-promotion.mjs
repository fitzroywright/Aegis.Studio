export const assetIdPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const assetId = new RegExp('^'+assetIdPattern+'$');
const assetPath = (asset, variant) => `/api/v1/booking/assets/${asset.id}/${asset.version}/${variant}`;

export function promotionAssets(promotion) {
  if (!promotion) return [];
  return [promotion.image, promotion.audio, ...promotion.samples].filter(Boolean);
}

export function activePromotion(promotion, now) {
  if (!promotion || (promotion.startsAt && now < Date.parse(promotion.startsAt)) ||
      (promotion.endsAt && now >= Date.parse(promotion.endsAt))) return null;
  return promotion;
}

export function normalizePromotion(value, session, db, fail) {
  if (value == null) return undefined;
  const invalid = message => fail(400, 'invalid_promotion', message);
  if (typeof value !== 'object' || Array.isArray(value)) invalid('Advertising must be an object.');
  const text = (input, limit) => {
    if (input == null) return null;
    if (typeof input !== 'string' || input.length > limit) invalid('Advertising text exceeds the supported limits.');
    return input.trim() || null;
  };
  const timestamp = input => {
    if (input == null) return null;
    if (typeof input !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)$/.test(input) ||
        !Number.isFinite(Date.parse(input)) || new Date(input.slice(0,10)+'T00:00:00Z').toJSON()?.slice(0,10)!==input.slice(0,10))
      invalid('Use an ISO promotion timestamp with a time zone offset.');
    return new Date(input).toISOString();
  };
  const startsAt = timestamp(value.startsAt), endsAt = timestamp(value.endsAt);
  if (startsAt && endsAt && startsAt >= endsAt) invalid('The promotion must end after it starts.');
  const priceMinor = value.priceMinor ?? null, displayOrder = value.displayOrder ?? null;
  if (priceMinor !== null && (!Number.isSafeInteger(priceMinor) || priceMinor < session.depositMinor || priceMinor >= session.priceMinor))
    invalid('Promotional price must cover the deposit and be lower than the standard price.');
  if ((displayOrder !== null && (!Number.isInteger(displayOrder) || displayOrder < 0 || displayOrder > 10000)) ||
      (value.featured != null && typeof value.featured !== 'boolean')) invalid('Invalid display order or featured flag.');
  if (value.homepageBanner != null && typeof value.homepageBanner !== 'boolean')
    invalid('Invalid homepage banner flag.');
  const headline = text(value.headline,160);
  if (value.homepageBanner && (!headline || !value.image))
    invalid('Add a promotional headline and cover image for the homepage banner.');
  const inclusionInput = value.inclusions ?? [], sampleInput = value.samples ?? [];
  if (!Array.isArray(inclusionInput) || inclusionInput.length > 20 || !Array.isArray(sampleInput) || sampleInput.length > 8)
    invalid('Use at most 20 inclusions and 8 sample photographs.');
  const inclusions = inclusionInput.map(x => text(x,160));
  if (inclusions.includes(null)) invalid('Each inclusion needs a description.');
  const ids = new Set();
  const staged = db.prepare('SELECT content_type FROM booking_promotion_assets WHERE id=? AND version=? AND variant=? AND state=\'ready\'');
  const media = (asset, audio) => {
    if (asset == null) return null;
    if (typeof asset.id !== 'string' || typeof asset.version !== 'string' ||
        !assetId.test(asset.id) || !assetId.test(asset.version) || ids.has(asset.id))
      invalid('Choose distinct advertising media versions.');
    ids.add(asset.id);
    const altText = audio ? null : text(asset.altText,240);
    if (!audio && !altText) invalid('Every advertising photograph needs alternative text.');
    const mainType = staged.get(asset.id,asset.version,'main')?.content_type;
    if (audio ? !['audio/mpeg','audio/aac'].includes(mainType) :
        mainType !== 'image/webp' || staged.get(asset.id,asset.version,'thumbnail')?.content_type !== 'image/webp')
      fail(409, 'promotion_asset_missing', 'Publish all advertising media before referencing it.');
    return {id:asset.id, version:asset.version, ...(altText ? {altText} : {})};
  };
  const audioTranscript = text(value.audioTranscript,5000);
  const audio = media(value.audio,true);
  if (audio && !audioTranscript) invalid('Advertising audio needs a transcript.');
  const samples = sampleInput.map(x => media(x,false));
  if (samples.includes(null)) invalid('Each sample must reference a photograph.');
  return {headline, description:text(value.description,2000),
    image:media(value.image,false), audio, audioTranscript, samples, inclusions, priceMinor, startsAt, endsAt,
    featured:value.featured === true, displayOrder, ...(value.homepageBanner ? {homepageBanner:true} : {})};
}

function publicPromotion(promotion) {
  const image = asset => asset && {...asset,url:assetPath(asset,'main'),thumbnailUrl:assetPath(asset,'thumbnail'),publicationStatus:'Published'};
  const audio = promotion.audio && {...promotion.audio,url:assetPath(promotion.audio,'main'),publicationStatus:'Published'};
  return {...promotion,image:image(promotion.image),samples:promotion.samples.map(image),audio};
}

export function bookingCatalogView({studioRevision, sessionTypes, ...catalog}, now) {
  let next = Infinity;
  const visible = sessionTypes.map(({promotion, ...session}) => {
    if (session.active) {
      for (const date of [promotion?.startsAt,promotion?.endsAt]) {
        const time = Date.parse(date);
        if (time > now) next = Math.min(next,time);
      }
      const active = activePromotion(promotion,now);
      if (active) return {...session,promotion:publicPromotion(active),effectivePriceMinor:active.priceMinor ?? session.priceMinor};
    }
    return session;
  });
  visible.sort((a,b) => (a.promotion?.displayOrder ?? 10001)-(b.promotion?.displayOrder ?? 10001));
  return {...catalog, sessionTypes:visible, ...(next < Infinity ? {nextPromotionChangeAt:new Date(next).toISOString()} : {})};
}

const mpeg1Rates = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
const mpeg2Rates = [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
const sampleRates = [44100,48000,32000];

function mp3FrameLength(data) {
  if (data.length < 4 || data[0] !== 255 || (data[1] & 230) !== 226) return 0;
  const version = (data[1] >> 3) & 3, rate = data[2] >> 4, sample = (data[2] >> 2) & 3;
  if (version === 1 || rate === 0 || rate === 15 || sample === 3) return 0;
  const sampleRate = sampleRates[sample] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  return Math.floor((version === 3 ? 144000 * mpeg1Rates[rate] : 72000 * mpeg2Rates[rate]) / sampleRate) + ((data[2] >> 1) & 1);
}

function aacFrameLength(data) {
  if (data.length < 7 || data[0] !== 255 || (data[1] & 246) !== 240 || ((data[2] >> 2) & 15) > 12) return 0;
  const size = ((data[3] & 3) << 11) | (data[4] << 3) | (data[5] >> 5);
  return size > ((data[1] & 1) ? 7 : 9) ? size : 0;
}

export function validPromotionAudio(type, bytes) {
  const length = type === 'audio/mpeg' ? mp3FrameLength : aacFrameLength;
  let offset = 0, frames = 0;
  while (offset < bytes.length) {
    const size = length(bytes.subarray(offset));
    if (!size || offset + size > bytes.length) return false;
    offset += size;
    frames++;
  }
  return frames >= 2;
}
