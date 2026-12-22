import {festival,nextFestival} from '../src/festival.js';
import {inStudio,studioButton} from '../src/live-rescue.js';
import {advanceControl} from '../src/mission-control.js';
import { manifest } from './academy.js';
import { more } from '../src/league.js';
import { visibleStep } from './seminar.js';
import { hasBoard, lastFrame } from '../src/deck.js';
import { continuing } from '../src/fleet.js';

// A remote is a revocable clicker for the connected lecturer. It has no room
// mutation path. Neither the private dashboard nor arbitrary commands cross it.
export function remoteFrame(room, connected) {
  const step = visibleStep(room);
  const e = step && room.campaign?.id === step ? room.campaign : null;
  const phase = room.phase,
    round = room.weeks.length;
  const workshop = e?.kind === 'makers' && !e.stage && !e.closed;
  const final = e?.kind === 'spaceport' && e.week === 14 && !e.closed;
  const blocked = !!((e?.kind==='grandprix'&&!e.stage&&e.offers.length)||(workshop && e.proposals.length) || (final && manifest(room, e).includes(0)));
  const frame = step && hasBoard(room.segment) ? room.segment.frame : null;
  const openCheck = step && ['check', 'retry', 'exit'].includes(room.segment.part) && !room.segment.results;
  const tag = [round, phase, step, room.pauseId || 0, e?.stage, !!e?.closed, blocked].join('/') +
    (frame === null ? '' : '/frame/' + frame) + (step && room.segment?.results ? '/results' : '');
  const next = frame !== null && frame < lastFrame ? 'illustrate' :
    e && !e.closed ? 'seal' : !['lobby', 'results'].includes(phase) ? 'round' : 'next';
  const label = e?.kind==='roverConvoy'&&e.group!==undefined&&e.stage===2&&!e.closed?'Confirm tutorial on lecturer screen':festival(e?.kind)&&!e.closed?nextFestival(e):inStudio(e?.kind)&&!e.closed?(blocked?'Review courses on lecturer screen':studioButton(e)):e?.kind==='football'&&!e.closed?'Confirm tutorial on lecturer screen':workshop
    ? blocked
      ? 'Review designs on the lecturer screen'
      : 'Close without publishing'
    : final
    ? blocked
      ? 'Waiting for flight systems'
      : 'Launch spacecraft'
    : next === 'seal'
    ? advanceControl(e) || more(e) ||
      continuing(e) ||
      (['lecture', 'relay', 'disaster'].includes(e.kind) && e.stage < 2) ||
      (!e.stage && ['court', 'auction', 'compare'].includes(e.kind))
      ? 'Next stage'
      : 'Close and reveal'
    : next === 'illustrate'
    ? frame === -1 ? 'Open second example' : 'Next example frame'
    : next === 'next'
    ? openCheck ? 'Close check and show results' : 'Next planned activity · check lecturer screen for confirmation'
    : { vote: 'Advance vote', pair: 'Open second vote', revote: 'Reveal vote', code: 'Finish coding' }[phase];
  return { remote: true, connected, tag, phase, round, paused: !!room.hold, blocked, next, label };
}
export function remotePress(room, m) {
  const frame = remoteFrame(room, true);
  if (m.type !== 'press' || frame.tag !== m.tag) return null;
  if (m.button !== 'pause' && (frame.paused || frame.blocked || m.button !== frame.next)) return null;
  return { remotePress: m.button, tag: frame.tag };
}
