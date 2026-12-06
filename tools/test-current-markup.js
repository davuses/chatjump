const assert = require('node:assert/strict');
const { boot, wait, questionText } = require('./test-api-index');

async function until(predicate, label) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await wait(30);
  }
  assert.ok(predicate(), label);
}

(async () => {
  {
    const { window, doc } = boot({ modern: true, voice: true });
    await until(() => doc.querySelectorAll('#cgx-list .cgx-item').length === 10, 'voice chat indexed');
    doc.querySelector('#cgx-list .cgx-item:last-child').click();
    const bubble = () => doc.querySelector('[data-chatgpt-search-message-ids="u-10"] .whitespace-pre-wrap');
    await until(bubble, 'voice turn mounted before its transcript');
    assert.equal(doc.querySelector('#cgx-list .cgx-item:last-child .q').textContent, '[Media]');
    const pendingText = doc.createTextNode('');
    bubble().append(pendingText);
    await wait(350);
    pendingText.data = questionText(10);
    await until(() => doc.querySelector('#cgx-list .cgx-item:last-child .q')?.textContent === questionText(10),
      'mounted transcript replaces the API placeholder');
    const titles = [...doc.querySelectorAll('#cgx-list .q')].map(el => el.textContent);
    assert.equal(titles[0], '手机语音转写测试');
    assert.equal(titles[1], '[Media]', 'unmounted audio without available transcript keeps its placeholder');
    assert.equal(titles[9], questionText(10), 'mounted transcript takes precedence over API placeholder');
    window.close();
  }
  {
    const { window, doc } = boot({ modern: true, paged: true });
    await until(() => doc.querySelectorAll('#cgx-list .cgx-item').length === 10, 'API indexed all questions');
    assert.equal(doc.querySelector('[data-chatgpt-search-message-ids="u-1"]'), null);
    doc.querySelector('#cgx-list .cgx-item').click();
    await until(() => doc.querySelector('[data-chatgpt-search-message-ids="u-1"].cgx-highlight'),
      'one click reaches the first question across three delayed history pages');
    window.close();
  }
  for (const apiFails of [false, true]) {
    const { dom, doc, window, evaluate } = boot({ modern: true, apiFails });
    await until(() => doc.querySelector('#cgx-list .cgx-item'), 'sidebar loads');
    assert.equal(evaluate('CGXDom.currentStrategy()'), 'search-unit');
    assert.equal(doc.querySelectorAll('[data-message-id], [data-message-author-role]').length, 0);
    const cards = [...doc.querySelectorAll('#cgx-list .cgx-item')];
    assert.equal(cards.length, apiFails ? 2 : 10, 'API/DOM prompt indexing');
    assert.equal(doc.querySelectorAll('.cgx-toggle, .cgx-collapsed, #cgx-collapse-all, #cgx-expand-all').length, 0);
    const wanted = apiFails ? cards[0] : cards[3];
    const id = wanted.getAttribute('data-cgx-id').replace(/^cgx_/, '');
    wanted.click();
    await until(() => doc.querySelector(`[data-chatgpt-search-message-ids="${id}"].cgx-highlight`), 'current-layout question reached');
    const target = doc.querySelector(`[data-chatgpt-search-message-ids="${id}"]`);
    assert.ok(target.getBoundingClientRect().top >= 0 && target.getBoundingClientRect().top <= 384, 'target visible');
    assert.equal(doc.getElementById('cgx-status').textContent, '');
    if (!apiFails) {
      assert.equal(wanted.querySelector('.q').textContent, questionText(4));
      const first = doc.querySelectorAll('#cgx-list .cgx-item')[0];
      const last = doc.querySelectorAll('#cgx-list .cgx-item')[9];
      first.click();
      last.click();
      await until(() => doc.querySelector('[data-chatgpt-search-message-ids="u-10"].cgx-highlight'), 'latest click wins');
      const host = doc.getElementById('turn-host');
      host.insertAdjacentHTML('beforeend', '<div data-chatgpt-search-message-ids="u-new" data-chatgpt-search-unit-key="fallback-turn-10:0:user"><div data-user-message-bubble="true">A new question</div></div>');
      await until(() => doc.querySelectorAll('#cgx-list .cgx-item').length === 11, 'new-layout mutation detected');
    }
    window.close();
    dom.window.close();
  }
  console.log('Current-layout regressions passed: API, DOM fallback, virtualized jumps, rapid clicks, streaming additions, no folding.');
})().catch(error => { console.error(error); process.exit(1); });
