// Half-sprites are mirrored down the central pixel. Each course block has an
// original guardian with a distinct outline, so shape also identifies it.
const bosses = [
  {
    name: 'Dune Snapper', story: 'A rock crab is blocking the landing pad. Power the warning lights.',
    shell: 'o', light: 'y',
    sprite: [
      '   kk           ',
      '  koK   kk      ',
      ' koOk  kyyk     ',
      'koyOk  koKkkkkkk',
      'koyyk kOoyyyyyyy',
      'kook kOoooOOOOOO',
      ' kOk kOokkKKKKKK',
      'kookkOokKwwKKKKK',
      ' kOkkOkkKyywKKKK',
      '  kOOkKkkkKKKKKK',
      '   kOkoOoooooooo',
      '    kOooKkKkkKkK',
      '   kkkOoyyKyyKyy',
      '  kOOkKOOOOOOOOO',
      ' kOk  kkkkkkkkkk',
      ' kk   kOk    kOk',
      ' k    kk     kk ',
    ],
  },
  {
    name: 'Frost Warden', story: 'An ice guardian has frozen the relay. Restore the heater circuit.',
    shell: 'a', light: 'c',
    sprite: [
      '               k',
      '      k       kw',
      '      kw     kwy',
      '  k   kOk   kwyy',
      '  kk  kOok kwyoO',
      '  kwkkkyoOkyoOoo',
      '   kwyoOoyyyOooo',
      ' k  kOooOyyyoooo',
      ' kwkkkOooKKKKKKK',
      '  kyOkoKKKwwKKKK',
      '   kOoKkkKyywKKK',
      '  kyoOooKKKKKKKK',
      ' kyykkOooOOyyyyy',
      ' kwkkkkyyyoooooo',
      ' k kOykoOoyoOOOO',
      '    kOk koyoOkoy',
      '     kk  koOk ko',
      '      k   kk   k',
    ],
  },
  {
    name: 'Rotor Giant', story: 'A runaway digger is spinning in place. Reset its speed controller.',
    shell: 'w', light: 'y',
    sprite: [
      '   kk         kk',
      '  kyyk       kyy',
      '   kk    kkkkkkk',
      '   kk  kkOowwwww',
      '   kkkkkwwoOOOOO',
      ' kkyyykwoooOOOOO',
      'kOOOooKooKKKKKKK',
      'koyyooKkKkkKKKKw',
      'koyyooKkKkyKKKwy',
      'kOOOooKkKkkKKKwy',
      ' kkkkkKooKKKKKKw',
      ' koookkwwoyyyyyy',
      'koOyookkwoOOOOOO',
      'koOkookkkkkkkkkk',
      ' kkkkkykykykykyk',
      '     kkkkkkkkkkk',
      '    koOOwokkoOOw',
      '   kkkkkkkkkkkkk',
    ],
  },
  {
    name: 'Storm Ray', story: 'A magnetic ray is bending the return signal. Retune the navigation array.',
    shell: 'r', light: 'c',
    sprite: [
      ' kk       k    k',
      ' kOk     kyk  ky',
      ' kyoK    kOk kyo',
      '  kyok   kyoKyoO',
      '   kOokkkyyoOooo',
      'kk  kOooOyyOOooo',
      'kykkkoOOoKKKKKKK',
      ' kooyyooKyyKKKKK',
      '  kOOooKkkwwKKKK',
      '   kkOooKKyywKKK',
      '  kOOokooKKKKKKK',
      ' kyykkkyooOOyyyy',
      'kykk   kooOoyyoO',
      'kk   kkyoOkOooOk',
      '    koOkk  kOOk ',
      '   kyk     kyk  ',
      '   kk      kk   ',
    ],
  },
];

export const bossInfo = week => bosses[week <= 4 ? 0 : week <= 7 ? 1 : week <= 11 ? 2 : 3];

export function drawBoss(boss, box, paint, cx, time, fraction) {
  const size = 2;
  const palette = { k: paint.k, K: paint.s, o: paint[boss.shell], O: paint.a, y: paint[boss.light], w: paint.W };
  const hit = time > 0 && time < 0.24 && fraction > 0;
  const x = cx - 31 + (hit ? Math.round(2 * Math.sin(time * 65)) : 0);
  const y = 25 + Math.round(Math.sin(time * Math.PI * 2) * 2);
  box(cx - 22, 72, 44, 2, paint.s);
  boss.sprite.forEach((line, row) => {
    const pixels = line + [...line.slice(0, -1)].reverse().join('');
    [...pixels].forEach((p, i) => {
      if (p === ' ') return;
      const colour = hit && p === 'o' ? paint.W : palette[p];
      box(x + i * size, y + row * size, size, size, colour);
    });
  });
  for (let i = 0; i < 3; i++) {
    const offset = (i - 1) * 9;
    box(cx + offset - 2, y + 37, 4, 2, paint[boss.light]);
    box(cx + offset - 1, y + 40 + Math.round(time * 3), 2, 2, paint.W);
  }
}
