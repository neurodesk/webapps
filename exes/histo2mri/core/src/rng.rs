//! Bit-exact ports of the two random streams the reference draws from:
//!
//! * `numpy.random.default_rng(seed)`: `SeedSequence` -> `PCG64` (XSL-RR 128/64), with
//!   `Generator.choice(n, size, replace=False)` (Floyd's algorithm with a hash set, then
//!   `_shuffle_int`, or the tail shuffle for large draws) and Lemire's bounded integers.
//! * `torch.Generator("cpu").manual_seed(seed)`: MT19937, with `torch.randperm(n)` on the CPU.

// ---------------------------------------------------------------- NumPy SeedSequence + PCG64

const INIT_A: u32 = 0x43b0_d7e5;
const MULT_A: u32 = 0x931e_8875;
const INIT_B: u32 = 0x8b51_f9dd;
const MULT_B: u32 = 0x58f3_8ded;
const MIX_MULT_L: u32 = 0xca01_f9dd;
const MIX_MULT_R: u32 = 0x4973_f715;
const XSHIFT: u32 = 16;
const POOL_SIZE: usize = 4;

fn hashmix(value: u32, hash_const: &mut u32) -> u32 {
    let mut v = value ^ *hash_const;
    *hash_const = hash_const.wrapping_mul(MULT_A);
    v = v.wrapping_mul(*hash_const);
    v ^ (v >> XSHIFT)
}

fn mix(x: u32, y: u32) -> u32 {
    let mut r = MIX_MULT_L
        .wrapping_mul(x)
        .wrapping_sub(MIX_MULT_R.wrapping_mul(y));
    r ^= r >> XSHIFT;
    r
}

/// `np.random.SeedSequence(seed).generate_state(n_words, np.uint32)` for a non-negative seed.
pub fn seed_sequence_state(seed: u64, n_words: usize) -> Vec<u32> {
    let mut entropy: Vec<u32> = Vec::new();
    let mut s = seed;
    if s == 0 {
        entropy.push(0);
    }
    while s > 0 {
        entropy.push((s & 0xFFFF_FFFF) as u32);
        s >>= 32;
    }
    let mut pool = [0u32; POOL_SIZE];
    let mut hc = INIT_A;
    for (i, p) in pool.iter_mut().enumerate() {
        *p = hashmix(if i < entropy.len() { entropy[i] } else { 0 }, &mut hc);
    }
    for i_src in 0..POOL_SIZE {
        for i_dst in 0..POOL_SIZE {
            if i_src != i_dst {
                let h = hashmix(pool[i_src], &mut hc);
                pool[i_dst] = mix(pool[i_dst], h);
            }
        }
    }
    for &e in entropy.iter().skip(POOL_SIZE) {
        for p in pool.iter_mut() {
            let h = hashmix(e, &mut hc);
            *p = mix(*p, h);
        }
    }
    let mut out = vec![0u32; n_words];
    let mut hc = INIT_B;
    for (i, o) in out.iter_mut().enumerate() {
        let mut v = pool[i % POOL_SIZE];
        v ^= hc;
        hc = hc.wrapping_mul(MULT_B);
        v = v.wrapping_mul(hc);
        v ^= v >> XSHIFT;
        *o = v;
    }
    out
}

const PCG_MULT: u128 = (0x2360_ED05_1FC6_5DA4u128 << 64) | 0x4385_DF64_9FCC_F645u128;

/// NumPy's `PCG64` bit generator (with its 32-bit output buffer).
#[derive(Debug, Clone)]
pub struct Pcg64 {
    state: u128,
    inc: u128,
    has_uint32: bool,
    uinteger: u32,
}

impl Pcg64 {
    /// `np.random.default_rng(seed)`.
    pub fn from_seed(seed: u64) -> Pcg64 {
        let w = seed_sequence_state(seed, 8);
        let v = |i: usize| (w[2 * i] as u64) | ((w[2 * i + 1] as u64) << 32);
        let initstate = ((v(0) as u128) << 64) | v(1) as u128;
        let initseq = ((v(2) as u128) << 64) | v(3) as u128;
        let mut r = Pcg64 {
            state: 0,
            inc: (initseq << 1) | 1,
            has_uint32: false,
            uinteger: 0,
        };
        r.step();
        r.state = r.state.wrapping_add(initstate);
        r.step();
        r
    }

    fn step(&mut self) {
        self.state = self.state.wrapping_mul(PCG_MULT).wrapping_add(self.inc);
    }

    pub fn next_u64(&mut self) -> u64 {
        self.step();
        let hi = (self.state >> 64) as u64;
        let lo = self.state as u64;
        (hi ^ lo).rotate_right((hi >> 58) as u32)
    }

    pub fn next_u32(&mut self) -> u32 {
        if self.has_uint32 {
            self.has_uint32 = false;
            return self.uinteger;
        }
        let next = self.next_u64();
        self.has_uint32 = true;
        self.uinteger = (next >> 32) as u32;
        next as u32
    }

    /// `random_bounded_uint64(bitgen, 0, rng, 0, use_masked=False)`: uniform in [0, rng].
    pub fn bounded(&mut self, rng: u64) -> u64 {
        if rng == 0 {
            return 0;
        }
        if rng <= 0xFFFF_FFFF {
            if rng == 0xFFFF_FFFF {
                return self.next_u32() as u64;
            }
            let rng_excl = rng as u32 + 1;
            let mut m = (self.next_u32() as u64) * rng_excl as u64;
            let mut leftover = m as u32;
            if leftover < rng_excl {
                let threshold = (u32::MAX - rng as u32) % rng_excl;
                while leftover < threshold {
                    m = (self.next_u32() as u64) * rng_excl as u64;
                    leftover = m as u32;
                }
            }
            return m >> 32;
        }
        if rng == u64::MAX {
            return self.next_u64();
        }
        let rng_excl = rng + 1;
        let mut m = (self.next_u64() as u128) * rng_excl as u128;
        let mut leftover = m as u64;
        if leftover < rng_excl {
            let threshold = (u64::MAX - rng) % rng_excl;
            while leftover < threshold {
                m = (self.next_u64() as u128) * rng_excl as u128;
                leftover = m as u64;
            }
        }
        (m >> 64) as u64
    }

    fn shuffle_int(&mut self, n: usize, first: usize, data: &mut [i64]) {
        let mut i = n;
        while i > first {
            i -= 1;
            let j = self.bounded(i as u64) as usize;
            data.swap(i, j);
        }
    }

    /// `Generator.choice(pop, size, replace=False)` (shuffle=True).
    pub fn choice_no_replace(&mut self, pop: usize, size: usize) -> Vec<i64> {
        assert!(size <= pop, "choice: size larger than population");
        let cutoff = 50;
        if pop > 10000 && size > pop / cutoff {
            let mut idx: Vec<i64> = (0..pop as i64).collect();
            self.shuffle_int(pop, (pop - size).max(1), &mut idx);
            return idx[pop - size..].to_vec();
        }
        let mut idx = vec![0i64; size];
        if size == 0 {
            return idx;
        }
        let set_size = (1.2 * size as f64) as u64;
        let mask = gen_mask(set_size);
        let set_size = (1 + mask) as usize;
        let mut hash_set = vec![u64::MAX; set_size];
        for j in (pop - size)..pop {
            let val = self.bounded(j as u64);
            let mut loc = (val & mask) as usize;
            while hash_set[loc] != u64::MAX && hash_set[loc] != val {
                loc = (loc + 1) & mask as usize;
            }
            if hash_set[loc] == u64::MAX {
                hash_set[loc] = val;
                idx[j - pop + size] = val as i64;
            } else {
                loc = (j as u64 & mask) as usize;
                while hash_set[loc] != u64::MAX {
                    loc = (loc + 1) & mask as usize;
                }
                hash_set[loc] = j as u64;
                idx[j - pop + size] = j as i64;
            }
        }
        self.shuffle_int(size, 1, &mut idx);
        idx
    }
}

/// numpy `_gen_mask`: smallest all-ones mask covering `max`.
fn gen_mask(max: u64) -> u64 {
    let mut mask = max;
    mask |= mask >> 1;
    mask |= mask >> 2;
    mask |= mask >> 4;
    mask |= mask >> 8;
    mask |= mask >> 16;
    mask |= mask >> 32;
    mask
}

// ---------------------------------------------------------------- torch CPU MT19937

/// PyTorch's CPU generator engine (`at::mt19937`).
#[derive(Debug, Clone)]
pub struct Mt19937 {
    state: [u32; 624],
    left: usize,
    next: usize,
}

impl Mt19937 {
    /// `torch.Generator("cpu").manual_seed(seed)`.
    pub fn new(seed: u64) -> Mt19937 {
        let mut state = [0u32; 624];
        state[0] = (seed & 0xFFFF_FFFF) as u32;
        for j in 1..624 {
            state[j] = 1_812_433_253u32
                .wrapping_mul(state[j - 1] ^ (state[j - 1] >> 30))
                .wrapping_add(j as u32);
        }
        Mt19937 {
            state,
            left: 1,
            next: 0,
        }
    }

    fn next_state(&mut self) {
        const M: usize = 397;
        let mix_bits = |u: u32, v: u32| (u & 0x8000_0000) | (v & 0x7fff_ffff);
        let twist =
            |u: u32, v: u32| (mix_bits(u, v) >> 1) ^ (if v & 1 != 0 { 0x9908_b0df } else { 0 });
        self.left = 624;
        self.next = 0;
        let s = &mut self.state;
        for j in 0..(624 - M) {
            s[j] = s[j + M] ^ twist(s[j], s[j + 1]);
        }
        for j in (624 - M)..623 {
            s[j] = s[j + M - 624] ^ twist(s[j], s[j + 1]);
        }
        s[623] = s[M - 1] ^ twist(s[623], s[0]);
    }

    /// One tempered 32-bit output (`generator->random()`).
    pub fn next_u32(&mut self) -> u32 {
        self.left -= 1;
        if self.left == 0 {
            self.next_state();
        }
        let mut y = self.state[self.next];
        self.next += 1;
        y ^= y >> 11;
        y ^= (y << 7) & 0x9d2c_5680;
        y ^= (y << 15) & 0xefc6_0000;
        y ^ (y >> 18)
    }

    /// `torch.randperm(n, generator=g)` on the CPU (n below 2^32 / 20).
    pub fn randperm(&mut self, n: usize) -> Vec<i64> {
        let mut r: Vec<i64> = (0..n as i64).collect();
        if n == 0 {
            return r;
        }
        for i in 0..n - 1 {
            let z = (self.next_u32() as u64 % (n - i) as u64) as usize;
            r.swap(i, z + i);
        }
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mt19937_reference_output() {
        // std::mt19937 with the default seed 5489: the 10000th output is 4123659995.
        let mut g = Mt19937::new(5489);
        let mut v = 0;
        for _ in 0..10000 {
            v = g.next_u32();
        }
        assert_eq!(v, 4_123_659_995);
    }

    #[test]
    fn choice_is_a_sample_without_replacement() {
        let mut r = Pcg64::from_seed(42);
        for _ in 0..100 {
            let s = r.choice_no_replace(11, 3);
            assert!(s.iter().all(|&v| (0..11).contains(&v)));
            assert!(s[0] != s[1] && s[1] != s[2] && s[0] != s[2]);
        }
    }
}
