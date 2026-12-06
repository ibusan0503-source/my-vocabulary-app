import { DefaultScheduler, Rating } from 'https://esm.sh/ts-fsrs@6.0.1?bundle';

const STORAGE_KEY = 'my-vocabulary-fsrs-v1';
const ACCESS_CODE_KEY = 'my-vocabulary-app-access-code';
const APP_VERSION = '1.0.0';
const MODE_LABELS = { 'en-ja': '英語 → 日本語', 'ja-en': '日本語 → 英語', 'cloze': '例文穴埋め' };
const RATINGS = [
  { key: 'Again', label: 'Again', sub: '思い出せない', cls: 'again' },
  { key: 'Hard', label: 'Hard', sub: '難しかった', cls: 'hard' },
  { key: 'Good', label: 'Good', sub: '思い出せた', cls: 'good' },
  { key: 'Easy', label: 'Easy', sub: '簡単だった', cls: 'easy' }
];

let scheduler;
let data = { words: [], reviews: [], settings: { desiredRetention: 0.9 }, version: APP_VERSION };
let currentView = 'home';
let currentMode = 'all';
let sessionQueue = [];
let sessionDone = 0;
let currentCard = null;
let revealed = false;
let activeFilter = 'all';
let searchTerm = '';
let toastTimer;
let deferredInstallPrompt = null;

const $ = (id) => document.getElementById(id);
const now = () => new Date();
const uid = () => (crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const safeText = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
const dateKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const asDate = (value) => value instanceof Date ? value : new Date(value);
const fmtDate = (value) => new Intl.DateTimeFormat('ja-JP', { month: 'short', day: 'numeric' }).format(asDate(value));
const fmtDue = (value) => {
  const d = asDate(value), diff = d - now();
  if (diff <= 0) return '復習できます';
  if (diff < 60 * 60 * 1000) return `${Math.max(1, Math.round(diff / 60000))}分後`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.max(1, Math.round(diff / 3600000))}時間後`;
  return fmtDate(d);
};
const isDue = (card) => asDate(card.dueAt).getTime() <= Date.now();

function serialiseCard(card) {
  return { ...card, dueAt: asDate(card.dueAt).toISOString(), lastReviewAt: card.lastReviewAt ? asDate(card.lastReviewAt).toISOString() : null };
}
function reviveCard(card) {
  return { ...card, dueAt: asDate(card.dueAt), lastReviewAt: card.lastReviewAt ? asDate(card.lastReviewAt) : null };
}
function saveData() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); }
  catch (error) { showToast('保存できなかったよ。空き容量を確認してね。'); console.error(error); }
  renderAll();
}
function loadData() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed && Array.isArray(parsed.words) && Array.isArray(parsed.reviews)) data = { ...data, ...parsed };
    }
  } catch (error) { console.error('Could not read saved data', error); }
}
function newFsrsCard(cardId) {
  return serialiseCard(scheduler.newCard({ cardId, now: now() }));
}
function ensureModeCards(word) {
  word.cards ||= {};
  for (const mode of ['en-ja', 'ja-en']) {
    if (!word.cards[mode]) word.cards[mode] = newFsrsCard(`${word.id}:${mode}`);
  }
  if (word.example && !word.cards.cloze) word.cards.cloze = newFsrsCard(`${word.id}:cloze`);
  if (!word.example && word.cards.cloze) delete word.cards.cloze;
}
function getCardsForMode(mode = 'all') {
  const cards = [];
  for (const word of data.words) {
    ensureModeCards(word);
    const modes = mode === 'all' ? Object.keys(word.cards) : [mode];
    for (const m of modes) {
      const card = word.cards[m];
      if (card && isDue(card)) cards.push({ word, mode: m, card });
    }
  }
  return cards.sort((a,b) => asDate(a.card.dueAt) - asDate(b.card.dueAt));
}
function getTotalDue() { return data.words.reduce((sum, w) => sum + Object.values(w.cards || {}).filter(isDue).length, 0); }
function getDueByMode() {
  const counts = { 'en-ja': 0, 'ja-en': 0, cloze: 0 };
  data.words.forEach(w => Object.entries(w.cards || {}).forEach(([mode, card]) => { if (counts[mode] !== undefined && isDue(card)) counts[mode]++; }));
  return counts;
}
function startReview() {
  sessionQueue = getCardsForMode(currentMode);
  sessionDone = 0;
  currentCard = sessionQueue.shift() || null;
  revealed = false;
  renderReview();
  navigate('review');
}
function nextReviewCard() {
  currentCard = sessionQueue.shift() || null;
  revealed = false;
  renderReview();
}
function clozeSentence(word) {
  if (!word.example) return '';
  const escaped = word.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    return word.example.replace(regex, '＿＿＿＿');
  } catch { return word.example; }
}
function normaliseAiResult(result) {
  const clean = {
    example: String(result?.example || '').trim(),
    translation: String(result?.translation || '').trim(),
    nuance: String(result?.nuance || '').trim()
  };
  if (!clean.example || !clean.translation) throw new Error('AIの回答に例文または日本語訳が含まれていないよ。');
  return clean;
}
async function requestAiExample(word) {
  const accessCode = localStorage.getItem(ACCESS_CODE_KEY) || '';
  if (!accessCode) throw new Error('先に「設定」からアプリ接続コードを保存してね。');
  let response;
  try {
    response = await fetch('/.netlify/functions/generate-example', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-access-code': accessCode },
      body: JSON.stringify({ word: word.word, meaning: word.meaning, note: word.note || '' })
    });
  } catch {
    throw new Error('AIサーバーに接続できなかったよ。Netlifyでアプリを再デプロイしたか確認してね。');
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `AI生成に失敗したよ（${response.status}）。`);
  return normaliseAiResult(payload);
}
function assignAiResult(word, result) {
  const clean = normaliseAiResult(result);
  word.example = clean.example;
  word.translation = clean.translation;
  word.nuance = clean.nuance;
  ensureModeCards(word);
  return clean;
}
async function addWord(event) {
  event.preventDefault();
  const wordValue = $('wordInput').value.trim();
  const meaningValue = $('meaningInput').value.trim();
  const noteValue = $('noteInput').value.trim();
  if (!wordValue || !meaningValue) return;
  if (data.words.some(w => w.word.toLowerCase() === wordValue.toLowerCase())) { showToast('その単語はもう登録されているよ。'); return; }
  const button = $('saveWordBtn');
  const originalLabel = button.innerHTML;
  button.disabled = true;
  button.textContent = 'AIが例文を作成中…';
  const draft = { id: uid(), word: wordValue, meaning: meaningValue, note: noteValue, example: '', translation: '', nuance: '', createdAt: now().toISOString(), cards: {} };
  try {
    const generated = await requestAiExample(draft);
    assignAiResult(draft, generated);
    ensureModeCards(draft);
    data.words.unshift(draft);
    saveData();
    $('addWordForm').reset();
    showToast('AI例文と一緒に単語を登録したよ！');
    openWordDetail(draft.id);
  } catch (error) {
    showToast(error.message || 'AI例文を生成できなかったよ。');
  } finally {
    button.disabled = false;
    button.innerHTML = originalLabel;
  }
}
function reviewCurrent(key) {
  if (!currentCard || !revealed) return;
  const grade = Rating[key];
  if (grade === undefined) { showToast('回答評価を読み込めなかったよ。'); return; }
  const word = data.words.find(w => w.id === currentCard.word.id);
  if (!word) return;
  const storedCard = reviveCard(word.cards[currentCard.mode]);
  let result;
  try { result = scheduler.review({ card: storedCard, grade, now: now() }); }
  catch (error) { console.error(error); showToast('復習スケジュールを更新できなかったよ。'); return; }
  word.cards[currentCard.mode] = serialiseCard(result.card);
  data.reviews.push({ id: uid(), wordId: word.id, word: word.word, mode: currentCard.mode, rating: key, correct: key !== 'Again', reviewedAt: now().toISOString(), dueAt: asDate(result.card.dueAt).toISOString(), stability: result.card.stability, difficulty: result.card.difficulty });
  if (data.reviews.length > 20000) data.reviews = data.reviews.slice(-20000);
  sessionDone++;
  saveData();
  nextReviewCard();
}
function showToast(message) {
  const toast = $('toast'); toast.textContent = message; toast.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}
function showModal(title, html) {
  $('modalTitle').textContent = title; $('modalBody').innerHTML = html; $('modalBackdrop').hidden = false;
}
function closeModal() { $('modalBackdrop').hidden = true; $('modalBody').innerHTML = ''; }
function navigate(view) {
  currentView = view;
  document.querySelectorAll('.view').forEach(section => section.classList.toggle('active', section.id === `view-${view}`));
  document.querySelectorAll('.nav-item[data-nav]').forEach(button => button.classList.toggle('active', button.dataset.nav === view));
  if (view === 'home') renderHome();
  if (view === 'words') renderWords();
  if (view === 'review') renderReview();
  if (view === 'settings') renderSettings();
  window.scrollTo({ top: 0, behavior: 'instant' });
}
function renderAll() { renderHome(); renderWords(); renderReview(); renderSettings(); }
function renderHome() {
  const due = getTotalDue(), breakdown = getDueByMode();
  $('dueCount').textContent = due;
  $('dueBreakdown').textContent = `英→日 ${breakdown['en-ja']} · 日→英 ${breakdown['ja-en']} · 穴埋め ${breakdown.cloze}`;
  $('totalWords').textContent = data.words.length;
  const todayReviews = data.reviews.filter(r => dateKey(new Date(r.reviewedAt)) === dateKey()).length;
  $('todayReviews').textContent = todayReviews;
  const correct = data.reviews.filter(r => r.correct).length;
  $('accuracy').textContent = data.reviews.length ? `${Math.round(correct / data.reviews.length * 100)}%` : '—';
  $('datePill').textContent = new Intl.DateTimeFormat('ja-JP', { month: 'short', day: 'numeric', weekday: 'short' }).format(now());
  $('navDueDot').classList.toggle('visible', due > 0);
  const recent = data.words.slice(0,4);
  $('recentWords').innerHTML = recent.length ? recent.map(word => `<button class="word-row" data-open-word="${safeText(word.id)}"><span class="word-initial">${safeText(word.word.slice(0,1).toUpperCase())}</span><span class="word-row-main"><span class="word-row-term">${safeText(word.word)}</span><span class="word-row-meaning">${safeText(word.meaning)}</span></span><span class="word-row-meta">${word.example ? '例文あり' : '学習中'}</span><span class="chevron">›</span></button>`).join('') : `<div class="empty-list">まだ単語が登録されていないよ。<br>最初の単語を追加してみよう。</div>`;
}
function renderReview() {
  document.querySelectorAll('.mode-chip').forEach(button => button.classList.toggle('active', button.dataset.mode === currentMode));
  if (!currentCard) {
    const due = getCardsForMode(currentMode).length;
    const total = data.words.reduce((n,w) => n + (currentMode === 'all' ? Object.keys(w.cards || {}).length : (w.cards?.[currentMode] ? 1 : 0)), 0);
    const title = due ? '復習カードを読み込もう' : '今は復習するカードがないよ';
    const text = due ? `現在${due}枚のカードが復習できるよ。` : '次のカードが復習時刻になるまで、単語を追加したり例文を見直したりできるよ。';
    $('sessionCount').textContent = `0 / ${due}`;
    $('reviewProgress').style.width = '0%';
    $('reviewStage').innerHTML = `<div class="empty-review"><div class="empty-illustration">${due ? '✳' : '✓'}</div><h2>${title}</h2><p>${text}</p>${due ? '<button class="button button-primary" id="loadReviewBtn">復習を始める</button>' : `<button class="button button-primary" id="addFromEmptyBtn">単語を追加する</button>`}</div>`;
    $('loadReviewBtn')?.addEventListener('click', startReview);
    $('addFromEmptyBtn')?.addEventListener('click', () => navigate('add'));
    return;
  }
  const total = sessionDone + sessionQueue.length + 1;
  const position = sessionDone + 1;
  $('sessionCount').textContent = `${position} / ${total}`;
  $('reviewProgress').style.width = `${Math.max(0, (sessionDone / total) * 100)}%`;
  const word = currentCard.word;
  const promptText = currentCard.mode === 'en-ja' ? word.word : currentCard.mode === 'ja-en' ? word.meaning : clozeSentence(word);
  const promptClass = currentCard.mode === 'ja-en' ? 'jp-prompt' : '';
  const answerHtml = currentCard.mode === 'en-ja'
    ? `<div class="answer-meaning">${safeText(word.meaning)}</div>${word.note ? `<div class="answer-translation">メモ：${safeText(word.note)}</div>` : ''}`
    : currentCard.mode === 'ja-en'
      ? `<div class="answer-meaning">${safeText(word.word)}</div>`
      : `<div class="answer-meaning">${safeText(word.word)}</div><div class="answer-example">${safeText(word.example || '')}</div><div class="answer-translation">${safeText(word.translation || '')}</div>`;
  const extras = currentCard.mode !== 'cloze' && word.example ? `<div class="answer-example">${safeText(word.example)}</div><div class="answer-translation">${safeText(word.translation || '')}</div>${word.nuance ? `<div class="answer-nuance">${safeText(word.nuance)}</div>` : ''}` : (word.nuance ? `<div class="answer-nuance">${safeText(word.nuance)}</div>` : '');
  $('reviewStage').innerHTML = `<article class="flashcard"><div class="flash-top"><span class="flash-type">${MODE_LABELS[currentCard.mode]}</span><span class="flash-index">CARD ${position.toString().padStart(2,'0')}</span></div><div class="flash-prompt"><div><h2 class="${promptClass}">${safeText(promptText)}</h2><div class="flash-hint">${currentCard.mode === 'cloze' ? '空欄に入る単語を思い出してね' : '意味を思い出してから答えを確認'}</div></div></div>${revealed ? `<div class="answer-area">${answerHtml}${extras}</div>` : `<button class="reveal-button" id="revealBtn">答えを確認する　↓</button>`}</article>${revealed ? `<div class="rating-intro">どのくらい思い出せた？ FSRSに評価を記録するよ。</div><div class="rating-grid">${RATINGS.map(r => `<button class="rating-button ${r.cls}" data-rating="${r.key}"><strong>${r.label}</strong><small>${r.sub}</small></button>`).join('')}</div>` : ''}`;
  $('revealBtn')?.addEventListener('click', () => { revealed = true; renderReview(); });
  document.querySelectorAll('[data-rating]').forEach(button => button.addEventListener('click', () => reviewCurrent(button.dataset.rating)));
}
function renderWords() {
  $('allWordCount').textContent = data.words.length;
  $('dueWordCount').textContent = data.words.filter(w => Object.values(w.cards || {}).some(isDue)).length;
  document.querySelectorAll('.filter-chip').forEach(button => button.classList.toggle('active', button.dataset.filter === activeFilter));
  const words = data.words.filter(w => {
    const match = !searchTerm || `${w.word} ${w.meaning} ${w.note}`.toLowerCase().includes(searchTerm.toLowerCase());
    const due = Object.values(w.cards || {}).some(isDue);
    return match && (activeFilter === 'all' || (activeFilter === 'due' && due) || (activeFilter === 'new' && data.reviews.every(r => r.wordId !== w.id)));
  });
  $('wordList').innerHTML = words.length ? words.map(w => `<button class="word-row" data-open-word="${safeText(w.id)}"><span class="word-initial">${safeText(w.word.slice(0,1).toUpperCase())}</span><span class="word-row-main"><span class="word-row-term">${safeText(w.word)}</span><span class="word-row-meaning">${safeText(w.meaning)}</span></span><span class="word-row-meta">${Object.values(w.cards || {}).some(isDue) ? '復習待ち' : '次回 ' + fmtDate(Math.min(...Object.values(w.cards || {}).map(c => asDate(c.dueAt).getTime())))}</span><span class="chevron">›</span></button>`).join('') : `<div class="empty-list">${data.words.length ? '条件に合う単語が見つからなかったよ。' : 'まだ単語が登録されていないよ。'}<br>「＋ 追加」から登録してね。</div>`;
}
function openWordDetail(id) {
  const word = data.words.find(w => w.id === id); if (!word) return;
  const nextDates = Object.entries(word.cards || {}).map(([mode,c]) => `<div class="settings-row"><div><strong>${MODE_LABELS[mode]}</strong><small>FSRSで算出した次回復習</small></div><span class="settings-value">${fmtDue(c.dueAt)}</span></div>`).join('');
  showModal('単語の詳細', `<div class="detail-word">${safeText(word.word)}</div><div class="detail-meaning">${safeText(word.meaning)}</div>${word.note ? `<div class="detail-block"><label>MY NOTE</label><p>${safeText(word.note)}</p></div>` : ''}${word.example ? `<div class="detail-block"><label>EXAMPLE</label><p>${safeText(word.example)}</p><p style="color:#818d82;margin-top:5px">${safeText(word.translation)}</p></div>` : `<div class="detail-block"><label>AI EXAMPLE</label><p class="muted">まだ例文がないよ。AI例文を生成して追加しよう。</p></div>`}${word.nuance ? `<div class="detail-block"><label>NUANCE</label><p>${safeText(word.nuance)}</p></div>` : ''}<div class="detail-block"><label>NEXT REVIEW</label>${nextDates}</div><div class="detail-actions"><button class="button button-outline" id="editWordBtn">編集</button><button class="button button-primary" id="aiWordBtn">✳ AI例文を作る</button></div><div class="detail-actions"><button class="button button-danger" id="deleteWordBtn">単語を削除</button></div>`);
  $('editWordBtn')?.addEventListener('click', () => editWord(id));
  $('aiWordBtn')?.addEventListener('click', async () => {
    const button = $('aiWordBtn');
    button.disabled = true;
    button.textContent = 'AIが作成中…';
    try {
      const generated = await requestAiExample(word);
      assignAiResult(word, generated);
      saveData();
      closeModal();
      openWordDetail(id);
      showToast('例文を生成して保存したよ！');
    } catch (error) {
      showToast(error.message || 'AI例文を生成できなかったよ。');
      button.disabled = false;
      button.textContent = '✳ AI例文を作る';
    }
  });
  $('deleteWordBtn')?.addEventListener('click', () => {
    if (!confirm(`「${word.word}」を削除する？この単語の復習履歴も削除されるよ。`)) return;
    data.words = data.words.filter(w => w.id !== id); data.reviews = data.reviews.filter(r => r.wordId !== id); closeModal(); saveData(); showToast('単語を削除したよ。');
  });
}
function editWord(id) {
  const word = data.words.find(w => w.id === id); if (!word) return;
  showModal('単語を編集', `<form class="modal-form" id="editWordForm"><label>英単語</label><input class="text-input" id="editWordValue" value="${safeText(word.word)}" required maxlength="80"><label>日本語の意味</label><input class="text-input" id="editMeaningValue" value="${safeText(word.meaning)}" required maxlength="180"><label>自分用メモ</label><textarea class="text-input textarea" id="editNoteValue" rows="2">${safeText(word.note || '')}</textarea><label>例文</label><textarea class="text-input textarea" id="editExampleValue" rows="2">${safeText(word.example || '')}</textarea><label>例文の日本語訳</label><textarea class="text-input textarea" id="editTranslationValue" rows="2">${safeText(word.translation || '')}</textarea><label>ニュアンス</label><textarea class="text-input textarea" id="editNuanceValue" rows="2">${safeText(word.nuance || '')}</textarea><button class="button button-primary full-button" type="submit">変更を保存</button></form>`);
  $('editWordForm').addEventListener('submit', event => {
    event.preventDefault();
    const nextWord = $('editWordValue').value.trim();
    const nextMeaning = $('editMeaningValue').value.trim();
    const nextExample = $('editExampleValue').value.trim();
    const duplicate = data.words.some(w => w.id !== id && w.word.toLowerCase() === nextWord.toLowerCase());
    if (duplicate) { showToast('その単語はすでに登録されているよ。'); return; }
    const lexicalChange = nextWord !== word.word || nextMeaning !== word.meaning;
    const exampleChange = nextExample !== (word.example || '');
    word.word = nextWord; word.meaning = nextMeaning; word.note = $('editNoteValue').value.trim(); word.example = nextExample; word.translation = $('editTranslationValue').value.trim(); word.nuance = $('editNuanceValue').value.trim();
    if (lexicalChange) {
      word.cards['en-ja'] = newFsrsCard(`${word.id}:en-ja`);
      word.cards['ja-en'] = newFsrsCard(`${word.id}:ja-en`);
      data.reviews = data.reviews.filter(r => !(r.wordId === id && ['en-ja','ja-en'].includes(r.mode)));
    }
    if (exampleChange) {
      if (nextExample) word.cards.cloze = newFsrsCard(`${word.id}:cloze`);
      else delete word.cards.cloze;
      data.reviews = data.reviews.filter(r => !(r.wordId === id && r.mode === 'cloze'));
    }
    ensureModeCards(word); saveData(); openWordDetail(id); showToast('変更を保存したよ。必要な復習カードは新しく始めるね。');
  });
}
function renderSettings() { /* settings are static; counts handled on home */ }
function exportData() {
  const blob = new Blob([JSON.stringify({ ...data, exportedAt: now().toISOString(), app: 'My Vocabulary' }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `my-vocabulary-${dateKey()}.json`; a.click(); URL.revokeObjectURL(url); showToast('バックアップを保存したよ。');
}
function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const imported = JSON.parse(String(reader.result));
      if (!Array.isArray(imported.words) || !Array.isArray(imported.reviews)) throw new Error('このバックアップ形式には対応していないよ。');
      if (!confirm(`${imported.words.length}語のデータで、現在のデータを置き換える？`)) return;
      data = { ...data, ...imported }; data.version = APP_VERSION; saveData(); showToast('バックアップを復元したよ。');
    } catch (error) { showToast(error.message || 'ファイルを読み込めなかったよ。'); }
  };
  reader.readAsText(file);
}
function showInstallHelp() {
  showModal('iPhoneのホーム画面に追加', `<ol class="install-steps"><li>このアプリをSafariで開く。</li><li>画面下の「共有」アイコンをタップ。</li><li>「ホーム画面に追加」を選ぶ。</li><li>右上の「追加」をタップ。</li></ol><div class="install-note">※このフォルダをダウンロードしただけでは、まだインストールできないよ。PWAとして使うには、HTTPSで公開されたURLが必要。公開後はこの手順で追加できるよ。</div>`);
}
function bindEvents() {
  document.querySelectorAll('[data-nav]').forEach(button => button.addEventListener('click', () => navigate(button.dataset.nav)));
  $('startReviewBtn').addEventListener('click', startReview);
  $('addWordForm').addEventListener('submit', addWord);
  $('searchInput').addEventListener('input', event => { searchTerm = event.target.value; renderWords(); });
  document.querySelectorAll('.filter-chip').forEach(button => button.addEventListener('click', () => { activeFilter = button.dataset.filter; renderWords(); }));
  document.querySelectorAll('.mode-chip').forEach(button => button.addEventListener('click', () => { currentMode = button.dataset.mode; sessionQueue = []; currentCard = null; sessionDone = 0; renderReview(); }));
  document.body.addEventListener('click', event => { const button = event.target.closest('[data-open-word]'); if (button) openWordDetail(button.dataset.openWord); });
  $('settingsBtn').addEventListener('click', () => navigate('settings'));
  $('appAccessCodeInput').value = localStorage.getItem(ACCESS_CODE_KEY) || '';
  $('saveApiSettingsBtn').addEventListener('click', () => {
    const value = $('appAccessCodeInput').value.trim();
    if (!value) { localStorage.removeItem(ACCESS_CODE_KEY); showToast('接続コードを削除したよ。'); return; }
    localStorage.setItem(ACCESS_CODE_KEY, value);
    showToast('アプリ接続コードをこの端末に保存したよ。');
  });
  $('installHelpBtn').addEventListener('click', showInstallHelp);
  $('closeModalBtn').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', event => { if (event.target === $('modalBackdrop')) closeModal(); });
  $('exportBtn').addEventListener('click', exportData);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', event => { const file = event.target.files?.[0]; if (file) importData(file); event.target.value = ''; });
  $('clearDataBtn').addEventListener('click', () => { if (!confirm('本当にすべての単語と復習履歴を削除する？この操作は元に戻せないよ。')) return; data = { words: [], reviews: [], settings: { desiredRetention: .9 }, version: APP_VERSION }; localStorage.removeItem(STORAGE_KEY); sessionQueue = []; currentCard = null; saveData(); showToast('すべてのデータを削除したよ。'); navigate('home'); });
  window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); deferredInstallPrompt = event; });
}

async function init() {
  try {
    scheduler = await DefaultScheduler({ version: 'FSRS-7', desiredRetention: 0.9, enableShortTerm: true, learningSteps: ['1m', '10m'], relearningSteps: ['10m'], enableFuzz: false, maximumInterval: 36500 });
  } catch (error) {
    console.error('FSRS failed to initialise', error);
    document.body.innerHTML = `<div style="max-width:560px;margin:50px auto;padding:24px;font-family:sans-serif;line-height:1.8"><h2>FSRSを読み込めなかったよ</h2><p>復習計算ライブラリの読み込みに失敗したみたい。インターネットに接続して、ページを再読み込みしてね。</p></div>`;
    return;
  }
  loadData();
  data.words.forEach(ensureModeCards);
  bindEvents();
  renderAll();
}

init();
