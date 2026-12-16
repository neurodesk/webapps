const clean = (s, n) =>
  typeof s === 'string' && s.trim() && s.length <= n && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s);
export function puzzleFields(item) {
  if (
    !clean(item?.title, 105) ||
    !clean(item.explain, 96) ||
    !Array.isArray(item.options) ||
    item.options.length !== 3 ||
    !item.options.every((s) => clean(s, 28)) ||
    new Set(item.options.map((s) => s.trim())).size !== 3 ||
    ![0, 1, 2].includes(item.key)
  )
    return null;
  const { title, explain, options, key } = item;
  return { title, explain, options: [...options], key };
}
export function readBank(text) {
  if (text.length > 65536) throw Error();
  const obj = JSON.parse(text);
  if (obj?.bank !== 1 || !Array.isArray(obj.items) || obj.items.length > 32) throw Error();
  return obj.items.map((item) => {
    const p = puzzleFields(item);
    if (!p) throw Error();
    return p;
  });
}
const printable = (s, n) =>
  typeof s === 'string' && s.trim() && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s.replace(/[\n\t]/g, ''));
const check = (v) => {
  if (!v) throw Error();
};
export function readLecture(text) {
  check(text.length <= 200000);
  const obj = JSON.parse(text);
  check(obj?.lecture === 1 && Array.isArray(obj.frames) && obj.frames.length && obj.frames.length <= 120);
  return obj.frames.map(({ kind, code, week, version, title, options, key, explain }) => {
    if (kind === 'poll') {
      check(
        printable(title, 1200) &&
          Array.isArray(options) &&
          options.length === 3 &&
          options.every((v) => printable(v, 500)) &&
          [0, 1, 2].includes(key) &&
          printable(explain, 1200),
      );
      return { kind, title, options, key, explain };
    }
    if (kind === 'checkpoint') {
      check(
        Number.isInteger(week) &&
          week >= 1 &&
          week <= 14 &&
          Number.isInteger(version) &&
          version >= 1 &&
          version <= 20,
      );
      return { kind, week, version };
    }
    check((kind === 'code' || kind === 'note') && printable(code, 3200));
    return { kind, code };
  });
}
export function captured(s, previousCode) {
  const frames = [];
  if (!s?.host || s.hold) return frames;
  const add = (tag, item) => frames.push([tag, item]);
  if (!s.custom && Number.isInteger(s.answer) && s.choices?.length === 3) {
    add('poll' + s.round, {
      kind: 'poll',
      title: s.question,
      options: s.choices.map(String),
      key: s.answer,
      explain: s.reason,
    });
  }
  const e = s.campaign;
  if (e?.kind === 'lecture') {
    if(e.stage===1) add('interactive'+e.id,{kind:'checkpoint',week:e.week,version:5+e.version});
    if(e.stage===1||e.closed) add('reveal'+e.id+'-'+e.stage,{kind:'poll',title:e.card.code,options:e.card.options,key:e.card.key,explain:e.card.why});
  }
  if (e?.kind === 'demo'){
    const tag='demo'+e.id+'-'+e.version;
    if (!e.spot || previousCode!==e.code) add(tag,{kind:'code',code:e.code});
    if(e.spot){
      add(tag+'spot',{kind:'note',code:e.spot});
      if(e.spot.startsWith('Trace complete'))add(tag+'test',{kind:'checkpoint',week:e.week,version:14});
    }
  }
  if (e?.kind === 'clinic') add('clinic' + e.id, { kind: 'note', code: e.example });
  const seg = s.segment;
  const versions = { check: [5], retry: [8], exit: [2, 7, 11] };
  if (seg && Object.hasOwn(versions, seg.part))
    for (const version of versions[seg.part])
      add('card' + seg.id + '-' + version, { kind: 'checkpoint', week: seg.week, version });
  return frames;
}
