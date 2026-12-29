// Distributions, regression and descriptive statistics.
import {
  def, alias, err, isError, collectNumbers, flatten, numeric, numResult, ordered, toNumber, toScalar,
  type FnCtx, type Matrix, type Order, type Scalar, type Value,
} from './registry';

const S = 'Statistical';
const NUM = (m = 'Invalid numeric argument.') => err('#NUM!', m);
const DIV0 = () => err('#DIV/0!', 'Not enough data.');
const NA = () => err('#N/A', 'Value not available.');
const R = undefined; // a required argument

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const mean = (ns: number[]) => sum(ns) / ns.length;
/** Logarithm of x to the power k. At x = 0 with k = 0 the power is 1. */
const logPower = (x: number, k: number) => (k === 0 ? 0 : k * Math.log(x));
const powerSum = (ns: number[], p: number) => {
  const m = mean(ns);
  return ns.reduce((a, b) => a + (b - m) ** p, 0);
};

/** Aggregate over all numbers of its arguments. `a` also counts text as 0 and booleans as 1/0. */
function aggregate(name: string, desc: string, fn: (ns: number[]) => Value, a = false) {
  def(S, name, `${name}(value1, [value2, ...])`, desc, 1, Infinity, 'raw', (args, ctx) => {
    const ns = collectNumbers(args, ctx, a ? { countBoolsInRanges: true, textAsZero: true } : {});
    if (isError(ns)) return ns;
    const r = fn(ns);
    return typeof r === 'number' ? numResult(r) : r;
  });
}

/** A data set followed by numeric parameters. */
function dataFn(name: string, syntax: string, desc: string, min: number, defaults: (number | undefined)[], fn: (ns: number[], ...p: number[]) => Scalar) {
  def(S, name, `${name}(${syntax})`, desc, min + 1, defaults.length + 1, 'raw', (args, ctx) => {
    const ns = collectNumbers([args[0]], ctx);
    if (isError(ns)) return ns;
    const p = params(args.slice(1), defaults, ctx);
    if (isError(p)) return p;
    const r = fn(ns, ...p);
    return typeof r === 'number' ? numResult(r) : r;
  });
}

/** The same for a function that only needs the numbers in ascending order. */
function orderFn(name: string, syntax: string, desc: string, min: number, defaults: (number | undefined)[], fn: (s: Order, ...p: number[]) => Scalar) {
  def(S, name, `${name}(${syntax})`, desc, min + 1, defaults.length + 1, 'raw', (args, ctx) => {
    const s = ordered(args[0], ctx);
    if (isError(s)) return s;
    const p = params(args.slice(1), defaults, ctx);
    if (isError(p)) return p;
    const r = fn(s, ...p);
    return typeof r === 'number' ? numResult(r) : r;
  });
}

function params(args: Value[], defaults: (number | undefined)[], ctx: FnCtx) {
  const out: number[] = [];
  for (let i = 0; i < defaults.length; i++) {
    const v = args[i] === undefined ? null : toScalar(args[i], ctx);
    const n = v === null ? defaults[i] ?? 0 : toNumber(v);
    if (isError(n)) return n;
    out.push(n);
  }
  return out;
}

/** Two equally long data sets; pairs containing a non-number are skipped. */
function paired(name: string, syntax: string, desc: string, fn: (ys: number[], xs: number[]) => Scalar) {
  def(S, name, `${name}(${syntax})`, desc, 2, 2, 'raw', (args, ctx) => {
    const p = pairs(args[0], args[1], ctx);
    if (isError(p)) return p;
    const r = fn(p[0], p[1]);
    return typeof r === 'number' ? numResult(r) : r;
  });
}

function pairs(left: Value, right: Value, ctx: FnCtx) {
  const a = flatten([left], ctx), b = flatten([right], ctx);
  if (a.length !== b.length) return NA();
  const out: [number[], number[]] = [[], []];
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (isError(x)) return x;
    if (isError(y)) return y;
    if (typeof x === 'number' && typeof y === 'number') {
      out[0].push(x);
      out[1].push(y);
    }
  }
  return out;
}

// ---------------------------------------------------------------- descriptive

aggregate('AVEDEV', 'Average absolute deviation from the mean.', (ns) => {
  const m = mean(ns);
  return ns.length ? mean(ns.map((x) => Math.abs(x - m))) : NUM();
});
aggregate('DEVSQ', 'Sum of squared deviations from the mean.', (ns) => (ns.length ? powerSum(ns, 2) : NUM()));
aggregate('GEOMEAN', 'Geometric mean of positive numbers.', (ns) => (!ns.length || ns.some((x) => x <= 0) ? NUM() : Math.exp(mean(ns.map(Math.log)))));
aggregate('HARMEAN', 'Harmonic mean of positive numbers.', (ns) => (!ns.length || ns.some((x) => x <= 0) ? NUM() : ns.length / sum(ns.map((x) => 1 / x))));
aggregate('SKEW', 'Skewness of a sample.', (ns) => {
  const n = ns.length, sd = Math.sqrt(powerSum(ns, 2) / (n - 1));
  return n < 3 || !sd ? DIV0() : (n / ((n - 1) * (n - 2))) * (powerSum(ns, 3) / sd ** 3);
});
aggregate('SKEW.P', 'Skewness of a population.', (ns) => {
  const n = ns.length, sd = Math.sqrt(powerSum(ns, 2) / n);
  return n < 3 || !sd ? DIV0() : powerSum(ns, 3) / n / sd ** 3;
});
aggregate('KURT', 'Excess kurtosis of a sample.', (ns) => {
  const n = ns.length, v = powerSum(ns, 2) / (n - 1);
  if (n < 4 || !v) return DIV0();
  return ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * (powerSum(ns, 4) / v ** 2) - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3));
});
const spread = (ns: number[], sample: number, root: boolean) => {
  if (ns.length <= sample) return DIV0();
  const v = powerSum(ns, 2) / (ns.length - sample);
  return root ? Math.sqrt(v) : v;
};
aggregate('STDEVA', 'Sample standard deviation counting text as 0.', (ns) => spread(ns, 1, true), true);
aggregate('STDEVPA', 'Population standard deviation counting text as 0.', (ns) => spread(ns, 0, true), true);
aggregate('VARA', 'Sample variance counting text as 0.', (ns) => spread(ns, 1, false), true);
aggregate('VARPA', 'Population variance counting text as 0.', (ns) => spread(ns, 0, false), true);
aggregate('MODE.MULT', 'Every most common value, as a column.', (ns) => {
  const counts = new Map<number, number>();
  for (const x of ns) counts.set(x, (counts.get(x) ?? 0) + 1);
  const best = [...counts.values()].reduce((a, b) => Math.max(a, b), 0);
  return best < 2 ? NA() : [...counts].filter(([, c]) => c === best).map(([x]): Scalar[] => [x]);
});

const ascending = (ns: number[]) => [...ns].sort((a, b) => a - b);
dataFn('TRIMMEAN', 'data, exclude_proportion', 'Mean without the outer part of a data set.', 1, [R], (ns, p) => {
  if (!ns.length || p < 0 || p >= 1) return NUM();
  const cut = Math.floor((ns.length * p) / 2 + 1e-9);
  return mean(ascending(ns).slice(cut, ns.length - cut));
});
const exclusive = (s: Order, p: number) => {
  const pos = p * (s.size + 1) - 1;
  if (!s.size || pos < 0 || pos > s.size - 1) return NUM();
  const lo = Math.floor(pos), x = s.at(lo);
  return x + ((lo + 1 < s.size ? s.at(lo + 1) : x) - x) * (pos - lo);
};
orderFn('PERCENTILE.EXC', 'data, percentile', 'Value at a percentile, excluding 0 and 1.', 1, [R], exclusive);
orderFn('QUARTILE.EXC', 'data, quartile', 'Quartile of a data set, excluding the ends.', 1, [R], (s, q) => exclusive(s, Math.trunc(q) / 4));
const percentRank = (s: Order, x: number, digits: number, ex: boolean): Scalar => {
  const n = s.size;
  if (!n || digits < 1) return NUM();
  if (x < s.at(0) || x > s.at(n - 1)) return NA();
  const at = s.while((y) => y < x);
  const pos = s.at(at) === x ? at : at - 1 + (x - s.at(at - 1)) / (s.at(at) - s.at(at - 1));
  const rank = ex ? (pos + 1) / (n + 1) : n === 1 ? 1 : pos / (n - 1);
  const f = 10 ** Math.trunc(digits);
  return Math.floor(rank * f + 1e-9) / f;
};
orderFn('PERCENTRANK', 'data, value, [significance]', 'Rank of a value as a proportion of a data set.', 1, [R, 3], (ns, x, d) => percentRank(ns, x, d, false));
alias('PERCENTRANK.INC', 'PERCENTRANK');
orderFn('PERCENTRANK.EXC', 'data, value, [significance]', 'Rank of a value as a proportion, excluding 0 and 1.', 1, [R, 3], (ns, x, d) => percentRank(ns, x, d, true));
def(S, 'RANK.AVG', 'RANK.AVG(value, data, [is_ascending])', 'Rank of a value. Ties share their average rank.', 2, 3, 'raw', (args, ctx) => {
  const p = params([args[0], args[2]], [0, 0], ctx);
  if (isError(p)) return p;
  const s = ordered(args[1], ctx);
  if (isError(s)) return s;
  const below = s.while((x) => x < p[0]), upTo = s.while((x) => x <= p[0]), ties = upTo - below;
  return ties ? (p[1] ? below : s.size - upTo) + (ties + 1) / 2 : NA();
});
def(S, 'FREQUENCY', 'FREQUENCY(data, bins)', 'Counts of values in each interval, as a column.', 2, 2, 'raw', (args, ctx) => {
  const ns = collectNumbers([args[0]], ctx), bins = collectNumbers([args[1]], ctx);
  if (isError(ns)) return ns;
  if (isError(bins)) return bins;
  // Counts stay in the order in which the bins are written.
  const order = bins.map((limit, i) => ({ limit, i })).sort((a, b) => a.limit - b.limit);
  const out: Matrix = Array.from({ length: bins.length + 1 }, () => [0]);
  for (const x of ns) {
    const at = order.find((b) => x <= b.limit)?.i ?? bins.length;
    (out[at][0] as number)++;
  }
  return out;
});

// ---------------------------------------------------------------- pairs and regression

const cross = (a: number[], b: number[]) => {
  const ma = mean(a), mb = mean(b);
  return a.reduce((t, x, i) => t + (x - ma) * (b[i] - mb), 0);
};
const slope = (ys: number[], xs: number[]) => cross(ys, xs) / cross(xs, xs);
const regression = (name: string, desc: string, need: number, fn: (ys: number[], xs: number[]) => number) =>
  paired(name, 'data_y, data_x', desc, (ys, xs) => (ys.length < need || !cross(xs, xs) ? DIV0() : fn(ys, xs)));
regression('SLOPE', 'Slope of the linear regression line.', 2, slope);
regression('INTERCEPT', 'Intercept of the linear regression line.', 2, (ys, xs) => mean(ys) - slope(ys, xs) * mean(xs));
regression('STEYX', 'Standard error of the regression.', 3, (ys, xs) => Math.sqrt(Math.max(0, cross(ys, ys) - cross(ys, xs) ** 2 / cross(xs, xs)) / (ys.length - 2)));
paired('RSQ', 'data_y, data_x', 'Square of the correlation coefficient.', (ys, xs) => (ys.length < 2 || !cross(xs, xs) || !cross(ys, ys) ? DIV0() : cross(ys, xs) ** 2 / (cross(xs, xs) * cross(ys, ys))));
alias('PEARSON', 'CORREL');
paired('COVAR', 'data_y, data_x', 'Population covariance.', (a, b) => (a.length ? cross(a, b) / a.length : DIV0()));
alias('COVARIANCE.P', 'COVAR');
paired('COVARIANCE.S', 'data_y, data_x', 'Sample covariance.', (a, b) => (a.length > 1 ? cross(a, b) / (a.length - 1) : DIV0()));
def(S, 'FORECAST', 'FORECAST(x, data_y, data_x)', 'Value on the linear regression line.', 3, 3, 'raw', (args, ctx) => {
  const x = toNumber(toScalar(args[0], ctx));
  if (isError(x)) return x;
  const p = pairs(args[1], args[2], ctx);
  if (isError(p)) return p;
  const [ys, xs] = p;
  return ys.length < 2 || !cross(xs, xs) ? DIV0() : numResult(mean(ys) + slope(ys, xs) * (x - mean(xs)));
});
alias('FORECAST.LINEAR', 'FORECAST');

// ---------------------------------------------------------------- special functions

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
export function gammaLn(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - gammaLn(1 - x);
  x--;
  let a = LANCZOS[0];
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

const TINY = 1e-300;
/** Lentz's method for b0 + a1/(b1 + a2/(b2 + ...)). */
function fraction(b0: number, term: (i: number) => [number, number]): number {
  let f = b0 || TINY, c = f, d = 0;
  for (let i = 1; i < 10_000; i++) {
    const [a, b] = term(i);
    d = 1 / (b + a * d || TINY);
    c = b + a / c || TINY;
    f *= c * d;
    if (Math.abs(c * d - 1) < 1e-16) break;
  }
  return f;
}

/** Regularized incomplete gamma functions [P(a,x), Q(a,x)]. */
function gammaParts(a: number, x: number): [number, number] {
  if (x <= 0) return [0, 1];
  const scale = Math.exp(a * Math.log(x) - x - gammaLn(a));
  if (x < a + 1) {
    let term = 1 / a, total = term;
    for (let n = a + 1; Math.abs(term) > Math.abs(total) * 1e-17; n++) total += term *= x / n;
    return [total * scale, 1 - total * scale];
  }
  const q = scale / fraction(x + 1 - a, (i) => [-i * (i - a), x + 2 * i + 1 - a]);
  return [1 - q, q];
}

/** Regularized incomplete beta function. */
function betaPart(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) return 1 - betaPart(1 - x, b, a);
  const scale = Math.exp(gammaLn(a + b) - gammaLn(a) - gammaLn(b) + a * Math.log(x) + b * Math.log1p(-x)) / a;
  return scale / fraction(1, (i) => {
    const m = i >> 1;
    return [i % 2 ? (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1)) : (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m)), 1];
  });
}

const normal = (z: number) => {
  const [p, q] = gammaParts(0.5, (z * z) / 2);
  return z < 0 ? q / 2 : 0.5 + p / 2;
};
const density = (z: number) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);

/** The x at which a rising function reaches p. `lo` is the lower end of its domain. */
function invert(cdf: (x: number) => number, p: number, lo: number): number {
  let hi = 1;
  if (lo === -Infinity) for (lo = -1; cdf(lo) > p && lo > -1e300; ) lo *= 2;
  while (cdf(hi) < p && hi < 1e300) hi *= 2;
  for (let i = 0; i < 1100; i++) {
    const mid = (lo + hi) / 2;
    if (mid === lo || mid === hi) break;
    if (cdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------- distributions

const dist = (name: string, syntax: string, desc: string, count: number, fn: (...a: number[]) => Scalar, defaults: number[] = []) =>
  numeric(S, name, `${name}(${syntax})`, desc, count, [...Array(count).fill(R), ...defaults], fn);
const probability = (p: number) => p > 0 && p < 1;

numeric('Math', 'GAMMALN', 'GAMMALN(value)', 'Natural logarithm of the gamma function.', 1, [R], (x) => (x <= 0 ? NUM() : gammaLn(x)));
alias('GAMMALN.PRECISE', 'GAMMALN');
numeric('Math', 'GAMMA', 'GAMMA(value)', 'Gamma function.', 1, [R], (x) => {
  if (x <= 0 && Number.isInteger(x)) return NUM();
  const g = Math.exp(gammaLn(x));
  if (Number.isInteger(x) && x < 19) return Math.round(g);
  return x < 0 && Math.floor(x) % 2 ? -g : g;
});
const erf = (x: number) => Math.sign(x) * gammaParts(0.5, x * x)[0];
numeric('Math', 'ERF', 'ERF(lower, [upper])', 'Error function, or its integral between two limits.', 1, [R, NaN], (a, b) => (Number.isNaN(b) ? erf(a) : erf(b) - erf(a)));
numeric('Math', 'ERFC', 'ERFC(value)', 'Complementary error function.', 1, [R], (x) => (x < 0 ? 1 - erf(x) : gammaParts(0.5, x * x)[1]));

dist('NORM.S.DIST', 'z, cumulative', 'Standard normal distribution.', 2, (z, c) => (c ? normal(z) : density(z)));
dist('NORMSDIST', 'z', 'Cumulative standard normal distribution.', 1, normal);
dist('NORM.S.INV', 'probability', 'Inverse of the cumulative standard normal distribution.', 1, (p) => (probability(p) ? invert(normal, p, -Infinity) : NUM()));
alias('NORMSINV', 'NORM.S.INV');
dist('NORM.DIST', 'x, mean, standard_deviation, cumulative', 'Normal distribution.', 4, (x, m, sd, c) => (sd <= 0 ? NUM() : c ? normal((x - m) / sd) : density((x - m) / sd) / sd));
alias('NORMDIST', 'NORM.DIST');
dist('NORM.INV', 'probability, mean, standard_deviation', 'Inverse of the cumulative normal distribution.', 3, (p, m, sd) => (probability(p) && sd > 0 ? m + sd * invert(normal, p, -Infinity) : NUM()));
alias('NORMINV', 'NORM.INV');
dist('LOGNORM.DIST', 'x, mean, standard_deviation, cumulative', 'Lognormal distribution.', 4, (x, m, sd, c) => (x <= 0 || sd <= 0 ? NUM() : c ? normal((Math.log(x) - m) / sd) : density((Math.log(x) - m) / sd) / (sd * x)));
dist('LOGNORM.INV', 'probability, mean, standard_deviation', 'Inverse of the cumulative lognormal distribution.', 3, (p, m, sd) => (probability(p) && sd > 0 ? Math.exp(m + sd * invert(normal, p, -Infinity)) : NUM()));
alias('LOGINV', 'LOGNORM.INV');
dist('STANDARDIZE', 'value, mean, standard_deviation', 'Distance from the mean in standard deviations.', 3, (x, m, sd) => (sd <= 0 ? NUM() : (x - m) / sd));
dist('PHI', 'value', 'Density of the standard normal distribution.', 1, density);
dist('GAUSS', 'z', 'Probability between the mean and z.', 1, (z) => normal(z) - 0.5);
dist('CONFIDENCE.NORM', 'alpha, standard_deviation, size', 'Half the width of a confidence interval, using a normal distribution.', 3, (a, sd, n) =>
  (probability(a) && sd > 0 && n >= 1 ? (-invert(normal, a / 2, -Infinity) * sd) / Math.sqrt(Math.trunc(n)) : NUM()));
alias('CONFIDENCE', 'CONFIDENCE.NORM');

dist('EXPON.DIST', 'x, lambda, cumulative', 'Exponential distribution.', 3, (x, l, c) => (x < 0 || l <= 0 ? NUM() : c ? -Math.expm1(-l * x) : l * Math.exp(-l * x)));
alias('EXPONDIST', 'EXPON.DIST');
dist('WEIBULL.DIST', 'x, shape, scale, cumulative', 'Weibull distribution.', 4, (x, a, b, c) =>
  (x < 0 || a <= 0 || b <= 0 ? NUM() : c ? -Math.expm1(-((x / b) ** a)) : (a / b) * (x / b) ** (a - 1) * Math.exp(-((x / b) ** a))));
alias('WEIBULL', 'WEIBULL.DIST');
dist('GAMMA.DIST', 'x, alpha, beta, cumulative', 'Gamma distribution.', 4, (x, a, b, c) =>
  (x < 0 || a <= 0 || b <= 0 ? NUM() : c ? gammaParts(a, x / b)[0] : Math.exp(logPower(x, a - 1) - x / b - a * Math.log(b) - gammaLn(a))));
alias('GAMMADIST', 'GAMMA.DIST');
dist('GAMMA.INV', 'probability, alpha, beta', 'Inverse of the cumulative gamma distribution.', 3, (p, a, b) => (p >= 0 && p < 1 && a > 0 && b > 0 ? b * invert((x) => gammaParts(a, x)[0], p, 0) : NUM()));
alias('GAMMAINV', 'GAMMA.INV');
dist('BETA.DIST', 'x, alpha, beta, cumulative, [lower], [upper]', 'Beta distribution.', 4, (x, a, b, c, lo, hi) => {
  if (a <= 0 || b <= 0 || x < lo || x > hi || lo === hi) return NUM();
  const y = (x - lo) / (hi - lo);
  return c ? betaPart(y, a, b) : Math.exp(gammaLn(a + b) - gammaLn(a) - gammaLn(b) + logPower(y, a - 1) + (b === 1 ? 0 : (b - 1) * Math.log1p(-y))) / (hi - lo);
}, [0, 1]);
dist('BETA.INV', 'probability, alpha, beta, [lower], [upper]', 'Inverse of the cumulative beta distribution.', 3, (p, a, b, lo, hi) =>
  (probability(p) && a > 0 && b > 0 && lo < hi ? lo + (hi - lo) * invert((x) => betaPart(x, a, b), p, 0) : NUM()), [0, 1]);

const chance = (k: number, n: number, p: number) =>
  (p === 0 ? (k ? 0 : 1) : p === 1 ? (k === n ? 1 : 0) : Math.exp(gammaLn(n + 1) - gammaLn(k + 1) - gammaLn(n - k + 1) + k * Math.log(p) + (n - k) * Math.log1p(-p)));
const atMost = (k: number, n: number, p: number) => (k < 0 ? 0 : k >= n ? 1 : betaPart(1 - p, n - k, k + 1));
dist('BINOM.DIST', 'successes, trials, probability, cumulative', 'Binomial distribution.', 4, (k, n, p, c) => {
  k = Math.trunc(k);
  n = Math.trunc(n);
  return k < 0 || k > n || p < 0 || p > 1 ? NUM() : c ? atMost(k, n, p) : chance(k, n, p);
});
alias('BINOMDIST', 'BINOM.DIST');
dist('BINOM.DIST.RANGE', 'trials, probability, successes, [upper_successes]', 'Probability of a number of successes in a range.', 3, (n, p, k, top) => {
  n = Math.trunc(n);
  k = Math.trunc(k);
  top = Number.isNaN(top) ? k : Math.trunc(top);
  return n < 0 || p < 0 || p > 1 || k < 0 || top < k || top > n ? NUM() : atMost(top, n, p) - atMost(k - 1, n, p);
}, [NaN]);
dist('BINOM.INV', 'trials, probability, target', 'Fewest successes that reach a cumulative probability.', 3, (n, p, target) => {
  n = Math.trunc(n);
  if (n < 0 || !probability(p) || !probability(target)) return NUM();
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (atMost(mid, n, p) >= target) hi = mid;
    else lo = mid + 1;
  }
  return lo;
});
alias('CRITBINOM', 'BINOM.INV');
dist('NEGBINOM.DIST', 'failures, successes, probability, cumulative', 'Negative binomial distribution.', 4, (f, s, p, c) => {
  f = Math.trunc(f);
  s = Math.trunc(s);
  return f < 0 || s < 1 || !probability(p) ? NUM() : c ? betaPart(p, s, f + 1) : (chance(s, f + s, p) * s) / (f + s);
});
dist('HYPGEOM.DIST', 'sample_successes, sample_size, population_successes, population_size, cumulative', 'Hypergeometric distribution.', 5, (x, n, M, N, c) => {
  [x, n, M, N] = [x, n, M, N].map(Math.trunc);
  const low = Math.max(0, n - (N - M));
  if (x < low || x > Math.min(n, M) || n <= 0 || n > N || M <= 0 || M > N || x - low > 100_000) return NUM();
  const choose = (a: number, b: number) => gammaLn(a + 1) - gammaLn(b + 1) - gammaLn(a - b + 1);
  let total = 0;
  for (let i = c ? low : x; i <= x; i++) total += Math.exp(choose(M, i) + choose(N - M, n - i) - choose(N, n));
  return total;
});
dist('POISSON.DIST', 'x, mean, cumulative', 'Poisson distribution.', 3, (x, m, c) => {
  x = Math.trunc(x);
  if (x < 0 || m < 0) return NUM();
  if (m === 0) return c || !x ? 1 : 0;
  return c ? gammaParts(x + 1, m)[1] : Math.exp(x * Math.log(m) - m - gammaLn(x + 1));
});
alias('POISSON', 'POISSON.DIST');

const chi = (x: number, k: number) => gammaParts(k / 2, x / 2);
dist('CHISQ.DIST', 'x, degrees_freedom, cumulative', 'Chi-squared distribution.', 3, (x, k, c) => {
  k = Math.trunc(k);
  return x < 0 || k < 1 ? NUM() : c ? chi(x, k)[0] : Math.exp(logPower(x, k / 2 - 1) - x / 2 - (k / 2) * Math.LN2 - gammaLn(k / 2));
});
dist('CHISQ.DIST.RT', 'x, degrees_freedom', 'Right tail of the chi-squared distribution.', 2, (x, k) => (x < 0 || k < 1 ? NUM() : chi(x, Math.trunc(k))[1]));
alias('CHIDIST', 'CHISQ.DIST.RT');
dist('CHISQ.INV', 'probability, degrees_freedom', 'Inverse of the chi-squared distribution.', 2, (p, k) => (p >= 0 && p < 1 && k >= 1 ? invert((x) => chi(x, Math.trunc(k))[0], p, 0) : NUM()));
dist('CHISQ.INV.RT', 'probability, degrees_freedom', 'Inverse of the right tail of the chi-squared distribution.', 2, (p, k) => (p > 0 && p <= 1 && k >= 1 ? invert((x) => -chi(x, Math.trunc(k))[1], -p, 0) : NUM()));
alias('CHIINV', 'CHISQ.INV.RT');

/** Probability of a value above |t|. */
const tail = (t: number, k: number) => betaPart(k / (k + t * t), k / 2, 0.5) / 2;
const student = (t: number, k: number) => (t < 0 ? tail(t, k) : 1 - tail(t, k));
const studentInv = (p: number, k: number) => (p === 0.5 ? 0 : Math.sign(p - 0.5) * invert((t) => -tail(t, k), -Math.min(p, 1 - p), 0));
dist('T.DIST', 'x, degrees_freedom, cumulative', "Student's t-distribution.", 3, (t, k, c) => {
  k = Math.trunc(k);
  return k < 1 ? NUM() : c ? student(t, k) : Math.exp(gammaLn((k + 1) / 2) - gammaLn(k / 2) - ((k + 1) / 2) * Math.log1p((t * t) / k)) / Math.sqrt(k * Math.PI);
});
dist('T.DIST.RT', 'x, degrees_freedom', "Right tail of Student's t-distribution.", 2, (t, k) => (k < 1 ? NUM() : student(-t, Math.trunc(k))));
dist('T.DIST.2T', 'x, degrees_freedom', "Both tails of Student's t-distribution.", 2, (t, k) => (t < 0 || k < 1 ? NUM() : 2 * tail(t, Math.trunc(k))));
dist('TDIST', 'x, degrees_freedom, tails', "One or both tails of Student's t-distribution.", 3, (t, k, n) => (t < 0 || k < 1 || ![1, 2].includes(Math.trunc(n)) ? NUM() : Math.trunc(n) * tail(t, Math.trunc(k))));
dist('T.INV', 'probability, degrees_freedom', "Inverse of Student's t-distribution.", 2, (p, k) => (probability(p) && k >= 1 ? studentInv(p, Math.trunc(k)) : NUM()));
dist('T.INV.2T', 'probability, degrees_freedom', "Two-tailed inverse of Student's t-distribution.", 2, (p, k) => (p > 0 && p <= 1 && k >= 1 ? Math.abs(studentInv(p / 2, Math.trunc(k))) : NUM()));
alias('TINV', 'T.INV.2T');
dist('CONFIDENCE.T', 'alpha, standard_deviation, size', "Half the width of a confidence interval, using Student's t-distribution.", 3, (a, sd, n) =>
  (!probability(a) || sd <= 0 || n < 1 ? NUM() : n < 2 ? DIV0() : (Math.abs(studentInv(a / 2, Math.trunc(n) - 1)) * sd) / Math.sqrt(Math.trunc(n))));

const fTail = (x: number, a: number, b: number) => betaPart(b / (b + a * x), b / 2, a / 2);
const fFn = (name: string, syntax: string, desc: string, fn: (x: number, a: number, b: number, c: number) => Scalar) =>
  dist(name, syntax, desc, syntax.split(',').length, (x, a, b, c) => (a < 1 || b < 1 ? NUM() : fn(x, Math.trunc(a), Math.trunc(b), c)));
fFn('F.DIST', 'x, degrees_freedom1, degrees_freedom2, cumulative', 'F-distribution.', (x, a, b, c) =>
  (x < 0 ? NUM() : c ? betaPart((a * x) / (b + a * x), a / 2, b / 2)
    : Math.exp(gammaLn((a + b) / 2) - gammaLn(a / 2) - gammaLn(b / 2) + (a / 2) * Math.log(a / b) + logPower(x, a / 2 - 1) - ((a + b) / 2) * Math.log1p((a * x) / b))));
fFn('F.DIST.RT', 'x, degrees_freedom1, degrees_freedom2', 'Right tail of the F-distribution.', (x, a, b) => (x < 0 ? NUM() : fTail(x, a, b)));
alias('FDIST', 'F.DIST.RT');
fFn('F.INV', 'probability, degrees_freedom1, degrees_freedom2', 'Inverse of the F-distribution.', (p, a, b) => (p >= 0 && p < 1 ? invert((x) => betaPart((a * x) / (b + a * x), a / 2, b / 2), p, 0) : NUM()));
fFn('F.INV.RT', 'probability, degrees_freedom1, degrees_freedom2', 'Inverse of the right tail of the F-distribution.', (p, a, b) => (p > 0 && p <= 1 ? invert((x) => -fTail(x, a, b), -p, 0) : NUM()));
alias('FINV', 'F.INV.RT');
dist('FISHER', 'value', 'Fisher transformation.', 1, (x) => (Math.abs(x) >= 1 ? NUM() : Math.atanh(x)));
dist('FISHERINV', 'value', 'Inverse of the Fisher transformation.', 1, Math.tanh);
dist('PERMUT', 'n, k', 'Number of permutations.', 2, (n, k) => {
  n = Math.trunc(n);
  k = Math.trunc(k);
  if (n <= 0 || k < 0 || k > n) return NUM();
  let r = 1;
  for (let i = 0; i < k && Number.isFinite(r); i++) r *= n - i;
  return r;
});
dist('PERMUTATIONA', 'n, k', 'Number of permutations with repetition.', 2, (n, k) => (n < 0 || k < 0 ? NUM() : Math.trunc(n) ** Math.trunc(k)));
