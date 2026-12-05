/* Shared by the public booking page and Studio's advertisement preview. */
window.StudioBookingSessionCard = (() => {
  const money = (minor, currency = 'JMD') => new Intl.NumberFormat('en-JM', {
    style:'currency', currency, maximumFractionDigits:2
  }).format(minor / 100);
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const image = (asset, sample = false) => {
    const node = element('img', '', sample ? '' : 'booking-card-cover');
    node.src = sample ? asset.thumbnailUrl || asset.url : asset.url;
    node.alt = asset.altText || '';
    node.loading = 'lazy';
    return node;
  };
  function render(session, {locationName, book, bookLabel = 'Book Now', preview = false} = {}) {
    const promo = session.promotion || {};
    const title = promo.headline || session.name;
    const card = element('article', '', 'booking-session-card');
    if (promo.featured) card.classList.add('is-featured');
    if (promo.image?.url) card.append(image(promo.image));
    const body = element('div', '', 'booking-card-body');
    if (promo.featured) body.append(element('span', 'Featured session', 'booking-card-featured'));
    body.append(element('h3', title));
    if (title !== session.name) body.append(element('p', session.name, 'booking-card-meta'));
    if (promo.description || session.description) body.append(element('p', promo.description || session.description));
    const locations = session.locations?.map(code => locationName?.(code) || code).join(', ');
    body.append(element('p', [`${session.durationMinutes} min`, locations].filter(Boolean).join(' · '), 'booking-card-meta'));
    if (promo.inclusions?.length) {
      const list = element('ul', '', 'booking-card-inclusions');
      for (const inclusion of promo.inclusions) list.append(element('li',inclusion));
      body.append(list);
    }
    const price = element('p', '', 'booking-card-price');
    const standard = money(session.priceMinor, session.currency);
    const effective = session.effectivePriceMinor ?? promo.priceMinor ?? session.priceMinor;
    if (effective < session.priceMinor) {
      const previous = element('del',standard);
      previous.setAttribute('aria-label', 'Standard price '+standard);
      const offer = element('strong',money(effective,session.currency));
      offer.setAttribute('aria-label', 'Promotional price '+offer.textContent);
      price.append(previous,offer);
    } else {
      price.append(element('strong',standard));
    }
    const depositText = session.depositMinor ? `Deposit ${money(session.depositMinor,session.currency)}` : 'No deposit required';
    if (session.tax?.recorded) price.append(element('span', 'Includes tax ' + money(session.tax.taxMinor, session.currency)));
    price.append(element('span',depositText));
    body.append(price);
    if (promo.samples?.length) {
      const samples = element('div', '', 'booking-card-samples');
      for (const asset of promo.samples) {
        if (!asset.url) continue;
        const link = element('a');
        link.href = asset.url;
        link.target = '_blank';
        link.rel = 'noopener';
        link.append(image(asset, true));
        if (!asset.altText) link.setAttribute('aria-label', 'View sample photograph');
        samples.append(link);
      }
      body.append(samples);
    }
    if (promo.audio?.url) {
      const player = element('audio');
      player.src = promo.audio.url;
      player.controls = true;
      player.preload = 'none';
      player.setAttribute('aria-label','Advertisement audio for '+title);
      body.append(player);
      if (promo.audioTranscript) {
        const transcript = element('details');
        transcript.append(element('summary','Audio transcript'),element('p',promo.audioTranscript));
        body.append(transcript);
      }
    }
    if (book || preview) {
      const button = element('button', bookLabel, 'button booking-card-action');
      button.type = 'button';
      button.setAttribute('aria-label',bookLabel+': '+session.name);
      button.disabled = !book;
      if (book) button.onclick = () => book(session);
      body.append(button);
    }
    card.append(body);
    return card;
  }
  return {render,money};
})();
