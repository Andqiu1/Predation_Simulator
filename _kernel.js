/* Builds the kernel: assembles the WebAssembly text below and writes the
 * bytes into js/kernel.js. Only needed after changing the text.
 *
 *   node _kernel.js
 *
 * No dependencies: the assembler at the bottom knows just the instructions used
 * here. js/kernel.js holds the same functions in plain JavaScript for browsers
 * without WebAssembly SIMD; both must give bit-identical results (_test.js
 * checks), or a world would grow differently on different computers.
 *
 * All pointers and lengths are in bytes. Every row is padded to a multiple of 16
 * bytes (four numbers), and `layer` takes its rows in fours.
 */
const fs = require('fs');
const path = require('path');

const SOURCE = `
(module
  (import "js" "mem" (memory 1))

  ;; y[r] = sum of w[r][i] * x[i]. Works on four rows at once: their sums run
  ;; side by side, so the processor never waits for one addition to finish.
  (func (export "layer") (param $w i32) (param $x i32) (param $y i32) (param $rows i32) (param $row i32)
    (local $i i32) (local $w1 i32) (local $w2 i32) (local $w3 i32)
    (local $a v128) (local $b v128) (local $c v128) (local $d v128) (local $v v128)
    (loop $next
      (local.set $a (v128.const f32x4 0 0 0 0))
      (local.set $b (local.get $a))
      (local.set $c (local.get $a))
      (local.set $d (local.get $a))
      (local.set $w1 (i32.add (local.get $w) (local.get $row)))
      (local.set $w2 (i32.add (local.get $w1) (local.get $row)))
      (local.set $w3 (i32.add (local.get $w2) (local.get $row)))
      (local.set $i (i32.const 0))
      (loop $sum
        (local.set $v (v128.load (i32.add (local.get $x) (local.get $i))))
        (local.set $a (f32x4.add (local.get $a) (f32x4.mul (local.get $v) (v128.load (i32.add (local.get $w) (local.get $i))))))
        (local.set $b (f32x4.add (local.get $b) (f32x4.mul (local.get $v) (v128.load (i32.add (local.get $w1) (local.get $i))))))
        (local.set $c (f32x4.add (local.get $c) (f32x4.mul (local.get $v) (v128.load (i32.add (local.get $w2) (local.get $i))))))
        (local.set $d (f32x4.add (local.get $d) (f32x4.mul (local.get $v) (v128.load (i32.add (local.get $w3) (local.get $i))))))
        (br_if $sum (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $row))))
      ;; Each row's four lanes add up as (0 + 2) + (1 + 3), all rows together.
      (local.set $v (f32x4.add
        (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $a) (local.get $b))
        (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $a) (local.get $b))))
      (local.set $d (f32x4.add
        (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $c) (local.get $d))
        (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $c) (local.get $d))))
      (v128.store (local.get $y) (f32x4.add
        (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $v) (local.get $d))
        (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $v) (local.get $d))))
      (local.set $y (i32.add (local.get $y) (i32.const 16)))
      (local.set $w (i32.add (local.get $w3) (local.get $row)))
      (br_if $next (local.tee $rows (i32.sub (local.get $rows) (i32.const 4))))))

  ;; p[i] = tanh(p[i]), by a rational approximation good to a few parts in 10^7:
  ;; x * (a polynomial in x^2) / (another), with x held to where tanh is not yet 1.
  (func (export "squash") (param $p i32) (param $bytes i32)
    (local $x v128) (local $s v128) (local $n v128) (local $d v128) (local $end i32)
    (local.set $end (i32.add (local.get $p) (local.get $bytes)))
    (loop $next
      (local.set $x (f32x4.pmax (f32x4.splat (f32.const -7.90738964080810547))
        (f32x4.pmin (f32x4.splat (f32.const 7.90738964080810547)) (v128.load (local.get $p)))))
      (local.set $s (f32x4.mul (local.get $x) (local.get $x)))
      (local.set $n (f32x4.splat (f32.const -2.76076847742355e-16)))
      (local.set $n (f32x4.add (f32x4.mul (local.get $n) (local.get $s)) (f32x4.splat (f32.const 2.00018790482477e-13))))
      (local.set $n (f32x4.add (f32x4.mul (local.get $n) (local.get $s)) (f32x4.splat (f32.const -8.60467152213735e-11))))
      (local.set $n (f32x4.add (f32x4.mul (local.get $n) (local.get $s)) (f32x4.splat (f32.const 5.12229709037114e-08))))
      (local.set $n (f32x4.add (f32x4.mul (local.get $n) (local.get $s)) (f32x4.splat (f32.const 1.48572235717979e-05))))
      (local.set $n (f32x4.add (f32x4.mul (local.get $n) (local.get $s)) (f32x4.splat (f32.const 6.37261928875436e-04))))
      (local.set $n (f32x4.add (f32x4.mul (local.get $n) (local.get $s)) (f32x4.splat (f32.const 4.89352455891786e-03))))
      (local.set $d (f32x4.splat (f32.const 1.19825839466702e-06)))
      (local.set $d (f32x4.add (f32x4.mul (local.get $d) (local.get $s)) (f32x4.splat (f32.const 1.18534705686654e-04))))
      (local.set $d (f32x4.add (f32x4.mul (local.get $d) (local.get $s)) (f32x4.splat (f32.const 2.26843463243900e-03))))
      (local.set $d (f32x4.add (f32x4.mul (local.get $d) (local.get $s)) (f32x4.splat (f32.const 4.89352518554385e-03))))
      (v128.store (local.get $p) (f32x4.div (f32x4.mul (local.get $x) (local.get $n)) (local.get $d)))
      (br_if $next (i32.lt_u (local.tee $p (i32.add (local.get $p) (i32.const 16))) (local.get $end)))))

  ;; One learning step for a layer. Each weight moves along its trace, then the
  ;; trace fades and takes in this step's gradient:
  ;; w[r][i] += rate * t[r][i], t[r][i] = decay * t[r][i] + g[r] * x[i].
  (func (export "learn") (param $w i32) (param $t i32) (param $x i32) (param $g i32) (param $rows i32) (param $row i32) (param $rate f32) (param $decay f32)
    (local $i i32) (local $p i32) (local $r v128) (local $k v128) (local $s v128) (local $v v128)
    (local.set $r (f32x4.splat (local.get $rate)))
    (local.set $k (f32x4.splat (local.get $decay)))
    (loop $next
      (local.set $s (v128.load32_splat (local.get $g)))
      (local.set $i (i32.const 0))
      (loop $cell
        (local.set $v (v128.load (i32.add (local.get $t) (local.get $i))))
        (local.set $p (i32.add (local.get $w) (local.get $i)))
        (v128.store (local.get $p) (f32x4.add (v128.load (local.get $p)) (f32x4.mul (local.get $r) (local.get $v))))
        (v128.store (i32.add (local.get $t) (local.get $i)) (f32x4.add (f32x4.mul (local.get $k) (local.get $v))
          (f32x4.mul (local.get $s) (v128.load (i32.add (local.get $x) (local.get $i))))))
        (br_if $cell (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $row))))
      (local.set $g (i32.add (local.get $g) (i32.const 4)))
      (local.set $w (i32.add (local.get $w) (local.get $row)))
      (local.set $t (i32.add (local.get $t) (local.get $row)))
      (br_if $next (local.tee $rows (i32.sub (local.get $rows) (i32.const 1))))))

  ;; Passes gradients down a layer, through the slope of tanh below it:
  ;; d[i] = (sum over rows of g[r] * w[r][i]) * (1 - h[i]^2).
  (func (export "back") (param $w i32) (param $g i32) (param $h i32) (param $d i32) (param $rows i32) (param $row i32) (param $bytes i32)
    (local $a v128) (local $v v128) (local $p i32) (local $q i32) (local $end i32) (local $stop i32)
    (local.set $end (i32.add (local.get $d) (local.get $bytes)))
    (local.set $stop (i32.add (local.get $g) (i32.shl (local.get $rows) (i32.const 2))))
    (loop $next
      (local.set $a (v128.const f32x4 0 0 0 0))
      (local.set $p (local.get $w))
      (local.set $q (local.get $g))
      (loop $sum
        (local.set $a (f32x4.add (local.get $a) (f32x4.mul (v128.load32_splat (local.get $q)) (v128.load (local.get $p)))))
        (local.set $p (i32.add (local.get $p) (local.get $row)))
        (br_if $sum (i32.lt_u (local.tee $q (i32.add (local.get $q) (i32.const 4))) (local.get $stop))))
      (local.set $v (v128.load (local.get $h)))
      (v128.store (local.get $d) (f32x4.mul (local.get $a)
        (f32x4.sub (f32x4.splat (f32.const 1)) (f32x4.mul (local.get $v) (local.get $v)))))
      (local.set $h (i32.add (local.get $h) (i32.const 16)))
      (local.set $w (i32.add (local.get $w) (i32.const 16)))
      (br_if $next (i32.lt_u (local.tee $d (i32.add (local.get $d) (i32.const 16))) (local.get $end)))))

  ;; Housekeeping: weights spring back toward birth and stay within the limit,
  ;; and traces that have faded to dust become zero.
  (func (export "settle") (param $w i32) (param $b i32) (param $t i32) (param $bytes i32) (param $keep f32) (param $limit f32) (param $dust f32)
    (local $v v128) (local $end i32)
    (local.set $end (i32.add (local.get $w) (local.get $bytes)))
    (loop $next
      (local.set $v (v128.load (local.get $b)))
      (v128.store (local.get $w) (f32x4.pmax (f32x4.splat (f32.neg (local.get $limit))) (f32x4.pmin (f32x4.splat (local.get $limit))
        (f32x4.add (local.get $v) (f32x4.mul (f32x4.splat (local.get $keep)) (f32x4.sub (v128.load (local.get $w)) (local.get $v)))))))
      (local.set $v (v128.load (local.get $t)))
      (v128.store (local.get $t) (v128.and (local.get $v) (f32x4.ge (f32x4.abs (local.get $v)) (f32x4.splat (local.get $dust)))))
      (local.set $b (i32.add (local.get $b) (i32.const 16)))
      (local.set $t (i32.add (local.get $t) (i32.const 16)))
      (br_if $next (i32.lt_u (local.tee $w (i32.add (local.get $w) (i32.const 16))) (local.get $end)))))

  ;; ---- looking around ----
  ;; $s points at the scene, whose layout is described in js/kernel.js. Every
  ;; list is several arrays, $span bytes apart, padded to a multiple of 16 bytes
  ;; with things too far away to see.

  ;; Lists the circles (rocks, or marsh) that come within range: how far off each
  ;; is in x and y, its radius squared, and its distance squared less that, which
  ;; is below 0 inside it. Adds them after the $to bytes already in the scene's
  ;; list and returns its new length, padded. Notes the nearest circle's edge too.
  (func (export "near") (param $s i32) (param $x i32) (param $span i32) (param $bytes i32) (param $to i32) (result i32)
    (local $i i32) (local $bits i32) (local $p i32) (local $q i32) (local $best f32)
    (local $ax v128) (local $ay v128) (local $range v128) (local $dx v128) (local $dy v128) (local $d2 v128) (local $r v128) (local $gap v128)
    (local.set $best (f32.const inf))
    (local.set $ax (v128.load32_splat (local.get $s)))
    (local.set $ay (v128.load32_splat offset=4 (local.get $s)))
    (local.set $range (v128.load32_splat offset=24 (local.get $s)))
    (block $done
      (br_if $done (i32.eqz (local.get $bytes)))
      (loop $next
        (local.set $p (i32.add (local.get $x) (local.get $i)))
        (local.set $dx (f32x4.sub (v128.load (local.get $p)) (local.get $ax)))
        (local.set $p (i32.add (local.get $p) (local.get $span)))
        (local.set $dy (f32x4.sub (v128.load (local.get $p)) (local.get $ay)))
        (local.set $r (v128.load (i32.add (local.get $p) (local.get $span))))
        (local.set $d2 (f32x4.add (f32x4.mul (local.get $dx) (local.get $dx)) (f32x4.mul (local.get $dy) (local.get $dy))))
        (local.set $gap (f32x4.sub (f32x4.sqrt (local.get $d2)) (local.get $r)))
        (local.set $bits (i32x4.bitmask (v128.or (f32x4.lt (local.get $gap) (local.get $range)) (f32x4.lt (local.get $gap) (f32x4.splat (local.get $best))))))
        (if (local.get $bits) (then
          (local.set $r (f32x4.mul (local.get $r) (local.get $r)))
          (v128.store offset=96 (local.get $s) (local.get $gap))
          (v128.store offset=112 (local.get $s) (local.get $r))
          (v128.store offset=128 (local.get $s) (local.get $dx))
          (v128.store offset=144 (local.get $s) (local.get $dy))
          (v128.store offset=160 (local.get $s) (f32x4.sub (local.get $d2) (local.get $r)))
          (loop $lane
            (local.set $p (i32.add (local.get $s) (i32.shl (i32.ctz (local.get $bits)) (i32.const 2))))
            (if (f32.lt (f32.load offset=96 (local.get $p)) (local.get $best)) (then
              (local.set $best (f32.load offset=96 (local.get $p)))
              (f32.store offset=76 (local.get $s) (f32.load offset=128 (local.get $p)))
              (f32.store offset=80 (local.get $s) (f32.load offset=144 (local.get $p)))))
            (if (f32.lt (f32.load offset=96 (local.get $p)) (f32.load offset=24 (local.get $s))) (then
              (local.set $q (i32.add (local.get $s) (local.get $to)))
              (f32.store offset=512 (local.get $q) (f32.load offset=128 (local.get $p)))
              (f32.store offset=3072 (local.get $q) (f32.load offset=144 (local.get $p)))
              (f32.store offset=5632 (local.get $q) (f32.load offset=112 (local.get $p)))
              (f32.store offset=8192 (local.get $q) (f32.load offset=160 (local.get $p)))
              (local.set $to (i32.add (local.get $to) (i32.const 4)))))
            (br_if $lane (local.tee $bits (i32.and (local.get $bits) (i32.sub (local.get $bits) (i32.const 1))))))))
        (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $bytes)))))
    (f32.store offset=72 (local.get $s) (local.get $best))
    ;; Pad with circles that can't hide or stop anything.
    (block $full
      (loop $pad
        (br_if $full (i32.eqz (i32.and (local.get $to) (i32.const 15))))
        (local.set $q (i32.add (local.get $s) (local.get $to)))
        (f32.store offset=512 (local.get $q) (f32.const 0))
        (f32.store offset=3072 (local.get $q) (f32.const 0))
        (f32.store offset=5632 (local.get $q) (f32.const -1))
        (f32.store offset=8192 (local.get $q) (f32.const 1))
        (local.set $to (i32.add (local.get $to) (i32.const 4)))
        (br $pad)))
    (local.get $to))

  ;; How close the nearest obstacle is down the middle of each sector, as a
  ;; strength: 0 at the edge of sight, 1 when touching. $from is how far a clear
  ;; ray reaches. Clears the scene's other channels ready for scan.
  (func (export "rays") (param $s i32) (param $from f32) (param $bytes i32)
    (local $h i32) (local $j i32) (local $end i32) (local $p i32)
    (local $cos v128) (local $sin v128) (local $dx v128) (local $dy v128) (local $d v128) (local $al v128) (local $out f32)
    (local.set $cos (v128.load32_splat offset=8 (local.get $s)))
    (local.set $sin (v128.load32_splat offset=12 (local.get $s)))
    (local.set $end (i32.add (local.get $s) (local.get $bytes)))
    (loop $half
      (local.set $p (i32.add (local.get $s) (local.get $h)))
      (local.set $dx (f32x4.sub (f32x4.mul (local.get $cos) (v128.load offset=448 (local.get $p))) (f32x4.mul (local.get $sin) (v128.load offset=480 (local.get $p)))))
      (local.set $dy (f32x4.add (f32x4.mul (local.get $sin) (v128.load offset=448 (local.get $p))) (f32x4.mul (local.get $cos) (v128.load offset=480 (local.get $p)))))
      ;; The walls. A ray along a wall divides by 0, which pmin ignores.
      (local.set $d (f32x4.pmin (f32x4.splat (local.get $from)) (f32x4.div
        (v128.bitselect (v128.load32_splat (local.get $s))
          (f32x4.sub (v128.load32_splat offset=84 (local.get $s)) (v128.load32_splat (local.get $s)))
          (f32x4.lt (local.get $dx) (v128.const f32x4 0 0 0 0)))
        (f32x4.abs (local.get $dx)))))
      (local.set $d (f32x4.pmin (local.get $d) (f32x4.div
        (v128.bitselect (v128.load32_splat offset=4 (local.get $s))
          (f32x4.sub (v128.load32_splat offset=88 (local.get $s)) (v128.load32_splat offset=4 (local.get $s)))
          (f32x4.lt (local.get $dy) (v128.const f32x4 0 0 0 0)))
        (f32x4.abs (local.get $dy)))))
      (local.set $j (local.get $s))
      (block $clear
        (br_if $clear (i32.eqz (local.get $bytes)))
        (loop $circle
          (block $skip
            (local.set $out (f32.load offset=8192 (local.get $j)))
            (br_if $skip (f32.le (local.get $out) (f32.const 0))) ;; standing in it
            (local.set $al (f32x4.add (f32x4.mul (v128.load32_splat offset=512 (local.get $j)) (local.get $dx))
              (f32x4.mul (v128.load32_splat offset=3072 (local.get $j)) (local.get $dy))))
            ;; A ray that misses takes the root of a negative number, ignored too.
            (local.set $d (f32x4.pmin (local.get $d) (v128.bitselect
              (f32x4.sub (local.get $al) (f32x4.sqrt (f32x4.sub (f32x4.mul (local.get $al) (local.get $al)) (f32x4.splat (local.get $out)))))
              (f32x4.splat (local.get $from))
              (f32x4.gt (local.get $al) (v128.const f32x4 0 0 0 0))))))
          (br_if $circle (i32.lt_u (local.tee $j (i32.add (local.get $j) (i32.const 4))) (local.get $end)))))
      (local.set $d (v128.and (f32x4.lt (local.get $d) (v128.load32_splat offset=24 (local.get $s)))
        (f32x4.sub (f32x4.splat (f32.const 1)) (f32x4.mul (local.get $d) (v128.load32_splat offset=20 (local.get $s))))))
      (local.set $p (i32.add (local.get $s) (i32.shl (local.get $h) (i32.const 2))))
      (v128.store offset=192 (local.get $p) (v128.const f32x4 0 0 0 0))
      (v128.store offset=208 (local.get $p) (v128.const f32x4 0 0 0 0))
      (v128.store offset=224 (local.get $p) (v128.const f32x4 0 0 0 0))
      (v128.store offset=240 (local.get $p) (v128.const f32x4 0 0 0 0))
      (f32.store offset=204 (local.get $p) (f32x4.extract_lane 0 (local.get $d)))
      (f32.store offset=220 (local.get $p) (f32x4.extract_lane 1 (local.get $d)))
      (f32.store offset=236 (local.get $p) (f32x4.extract_lane 2 (local.get $d)))
      (f32.store offset=252 (local.get $p) (f32x4.extract_lane 3 (local.get $d)))
      (br_if $half (i32.lt_u (local.tee $h (i32.add (local.get $h) (i32.const 16))) (i32.const 32)))))

  ;; Goes through some rows of a grid, sorted cell by cell, for what can be seen:
  ;; keeps the strongest sign in each sector and channel, and which one it was.
  ;; Also finds the nearest animal with the wanted mate key, seen or not. $start
  ;; points at the first cell's entry, $cells is how many bytes on the last ends,
  ;; and $rocks is the length of the scene's list of rocks, which hide things.
  (func (export "scan") (param $s i32) (param $x i32) (param $span i32) (param $start i32) (param $cells i32) (param $cols i32) (param $rows i32) (param $rocks i32)
    (local $i i32) (local $end i32) (local $p i32) (local $bits i32) (local $c i32) (local $j i32) (local $stop i32)
    (local $ax v128) (local $ay v128) (local $cos v128) (local $sin v128)
    (local $dx v128) (local $dy v128) (local $d2 v128) (local $in v128) (local $d v128) (local $u v128) (local $k v128)
    (local $X v128) (local $Y v128) (local $D v128) (local $rx v128) (local $ry v128) (local $r2 v128) (local $al v128)
    (local.set $ax (v128.load32_splat (local.get $s)))
    (local.set $ay (v128.load32_splat offset=4 (local.get $s)))
    (local.set $cos (v128.load32_splat offset=8 (local.get $s)))
    (local.set $sin (v128.load32_splat offset=12 (local.get $s)))
    (local.set $stop (i32.add (local.get $s) (local.get $rocks)))
    (loop $row
      (local.set $i (i32.shl (i32.load (local.get $start)) (i32.const 2)))
      (local.set $end (i32.shl (i32.load (i32.add (local.get $start) (local.get $cells))) (i32.const 2)))
      (block $empty
        (br_if $empty (i32.ge_u (local.get $i) (local.get $end)))
        (loop $next
          (block $none
            (local.set $p (i32.add (local.get $x) (local.get $i)))
            (local.set $dx (f32x4.sub (v128.load (local.get $p)) (local.get $ax)))
            (local.set $p (i32.add (local.get $p) (local.get $span)))
            (local.set $dy (f32x4.sub (v128.load (local.get $p)) (local.get $ay)))
            (local.set $p (i32.add (local.get $p) (local.get $span)))
            (local.set $d2 (f32x4.add (f32x4.mul (local.get $dx) (local.get $dx)) (f32x4.mul (local.get $dy) (local.get $dy))))
            ;; Within range, and not the one looking.
            (local.set $in (v128.and (f32x4.le (local.get $d2) (v128.load32_splat offset=16 (local.get $s)))
              (f32x4.gt (local.get $d2) (v128.const f32x4 0 0 0 0))))
            (br_if $none (i32.eqz (v128.any_true (local.get $in))))
            (v128.store offset=160 (local.get $s) (local.get $d2))
            (local.set $bits (i32x4.bitmask (v128.and (local.get $in)
              (i32x4.eq (v128.load (i32.add (local.get $p) (i32.shl (local.get $span) (i32.const 1)))) (v128.load32_splat offset=56 (local.get $s))))))
            (if (local.get $bits) (then
              (loop $mate
                (local.set $c (i32.shl (i32.ctz (local.get $bits)) (i32.const 2)))
                (local.set $j (i32.add (local.get $s) (local.get $c)))
                (if (f32.lt (f32.load offset=160 (local.get $j)) (f32.load offset=68 (local.get $s))) (then
                  (f32.store offset=68 (local.get $s) (f32.load offset=160 (local.get $j)))
                  (i32.store offset=64 (local.get $s) (i32.shr_u (i32.add (local.get $i) (local.get $c)) (i32.const 2)))))
                (br_if $mate (local.tee $bits (i32.and (local.get $bits) (i32.sub (local.get $bits) (i32.const 1))))))))
            ;; Which sector? Count the sector edges it lies beyond, going out from
            ;; straight ahead (each comparison gives -1 if so).
            (local.set $d (f32x4.sqrt (local.get $d2)))
            (local.set $u (f32x4.add (f32x4.mul (local.get $dx) (local.get $cos)) (f32x4.mul (local.get $dy) (local.get $sin))))
            (local.set $k (i32x4.add
              (i32x4.add (f32x4.lt (local.get $u) (f32x4.mul (local.get $d) (v128.load32_splat offset=32 (local.get $s))))
                (f32x4.lt (local.get $u) (f32x4.mul (local.get $d) (v128.load32_splat offset=36 (local.get $s)))))
              (i32x4.add (f32x4.lt (local.get $u) (f32x4.mul (local.get $d) (v128.load32_splat offset=40 (local.get $s))))
                (f32x4.lt (local.get $u) (f32x4.mul (local.get $d) (v128.load32_splat offset=44 (local.get $s)))))))
            (local.set $bits (i32x4.bitmask (v128.and (local.get $in) (i32x4.gt_s (local.get $k) (v128.load32_splat offset=28 (local.get $s))))))
            (br_if $none (i32.eqz (local.get $bits)))
            (v128.store offset=112 (local.get $s) (i32x4.add (v128.load (i32.add (local.get $p) (local.get $span))) (i32x4.shl
              (v128.bitselect (i32x4.add (v128.load32_splat offset=48 (local.get $s)) (local.get $k))
                (i32x4.sub (v128.load32_splat offset=52 (local.get $s)) (local.get $k))
                (f32x4.lt (f32x4.sub (f32x4.mul (local.get $dy) (local.get $cos)) (f32x4.mul (local.get $dx) (local.get $sin))) (v128.const f32x4 0 0 0 0)))
              (i32.const 2))))
            ;; Nearer and bigger is stronger.
            (v128.store offset=96 (local.get $s) (f32x4.pmin (f32x4.splat (f32.const 1)) (f32x4.mul (v128.load (local.get $p))
              (f32x4.sub (f32x4.splat (f32.const 1)) (f32x4.mul (local.get $d) (v128.load32_splat offset=20 (local.get $s)))))))
            (v128.store offset=128 (local.get $s) (local.get $dx))
            (v128.store offset=144 (local.get $s) (local.get $dy))
            (loop $lane
              (block $skip
                (local.set $p (i32.shl (i32.ctz (local.get $bits)) (i32.const 2)))
                (local.set $j (i32.add (local.get $s) (local.get $p)))
                (local.set $c (i32.add (local.get $s) (i32.shl (i32.load offset=112 (local.get $j)) (i32.const 2))))
                (br_if $skip (f32.le (f32.load offset=96 (local.get $j)) (f32.load offset=192 (local.get $c))))
                ;; A new strongest, unless a rock is in the way.
                (if (local.get $rocks) (then
                  (local.set $X (v128.load32_splat offset=128 (local.get $j)))
                  (local.set $Y (v128.load32_splat offset=144 (local.get $j)))
                  (local.set $D (v128.load32_splat offset=160 (local.get $j)))
                  (local.set $j (local.get $s))
                  (loop $rock
                    (local.set $rx (v128.load offset=512 (local.get $j)))
                    (local.set $ry (v128.load offset=3072 (local.get $j)))
                    (local.set $r2 (v128.load offset=5632 (local.get $j)))
                    (local.set $al (f32x4.add (f32x4.mul (local.get $rx) (local.get $X)) (f32x4.mul (local.get $ry) (local.get $Y))))
                    (local.set $u (f32x4.sub (f32x4.mul (local.get $rx) (local.get $Y)) (f32x4.mul (local.get $ry) (local.get $X))))
                    (local.set $dx (f32x4.sub (local.get $rx) (local.get $X)))
                    (local.set $dy (f32x4.sub (local.get $ry) (local.get $Y)))
                    (br_if $skip (v128.any_true (v128.bitselect
                      ;; behind the viewer: only if standing in it
                      (f32x4.le (v128.load offset=8192 (local.get $j)) (v128.const f32x4 0 0 0 0))
                      (v128.bitselect
                        ;; beyond the target: only if the target is in it
                        (f32x4.le (f32x4.add (f32x4.mul (local.get $dx) (local.get $dx)) (f32x4.mul (local.get $dy) (local.get $dy))) (local.get $r2))
                        ;; between them: how far it is off the line
                        (f32x4.le (f32x4.mul (local.get $u) (local.get $u)) (f32x4.mul (local.get $r2) (local.get $D)))
                        (f32x4.ge (local.get $al) (local.get $D)))
                      (f32x4.le (local.get $al) (v128.const f32x4 0 0 0 0)))))
                    (br_if $rock (i32.lt_u (local.tee $j (i32.add (local.get $j) (i32.const 16))) (local.get $stop))))
                  (local.set $j (i32.add (local.get $s) (local.get $p)))))
                (f32.store offset=192 (local.get $c) (f32.load offset=96 (local.get $j)))
                (i32.store offset=320 (local.get $c) (i32.shr_u (i32.add (local.get $i) (local.get $p)) (i32.const 2))))
              (br_if $lane (local.tee $bits (i32.and (local.get $bits) (i32.sub (local.get $bits) (i32.const 1)))))))
          (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $end)))))
      (local.set $start (i32.add (local.get $start) (local.get $cols)))
      (br_if $row (local.tee $rows (i32.sub (local.get $rows) (i32.const 1))))))

  ;; ---- drawing ----

  ;; Draws a straight line with soft edges over some rows of pixels, $row bytes
  ;; apart, the first starting at $p. In each it goes over $n times four pixels from
  ;; $x on (counted in 65536ths), though never starting left of $lo or right of $hi.
  ;; A pixel's distance from the middle of the line is $e at the start of a row and
  ;; grows by $per a pixel. It gets $edge less that of the colour, at most $cap, in
  ;; units of 1024 to one part in 256. $step and $down are how $x and $e change
  ;; from row to row.
  (func (export "line") (param $p i32) (param $row i32) (param $rows i32) (param $x i32) (param $step i32) (param $lo i32) (param $hi i32) (param $n i32) (param $e i32) (param $down i32) (param $per i32) (param $edge i32) (param $cap i32) (param $colour i32)
    (local $i i32) (local $k i32) (local $d v128) (local $a v128) (local $b v128) (local $v v128) (local $c v128)
    (local $lanes v128) (local $on v128) (local $soft v128) (local $most v128) (local $all v128) (local $half v128)
    (local.set $c (i16x8.extend_low_i8x16_u (i32x4.splat (local.get $colour))))
    (local.set $lanes (i32x4.mul (i32x4.splat (local.get $per)) (v128.const i32x4 0 1 2 3)))
    (local.set $on (i32x4.splat (i32.shl (local.get $per) (i32.const 2))))
    (local.set $soft (i32x4.splat (local.get $edge)))
    (local.set $most (i32x4.splat (local.get $cap)))
    (local.set $all (i32x4.splat (i32.const 0x01000100)))
    (local.set $half (i32x4.splat (i32.const 0x00800080)))
    (loop $next
      (local.set $i (i32.shr_s (local.get $x) (i32.const 16)))
      (local.set $i (select (local.get $lo) (local.get $i) (i32.lt_s (local.get $i) (local.get $lo))))
      (local.set $i (select (local.get $hi) (local.get $i) (i32.lt_s (local.get $hi) (local.get $i))))
      (local.set $d (i32x4.add (local.get $lanes) (i32x4.splat (i32.add (local.get $e) (i32.mul (local.get $i) (local.get $per))))))
      (local.set $i (i32.add (local.get $p) (i32.shl (local.get $i) (i32.const 2))))
      (local.set $k (local.get $n))
      (loop $group
        (local.set $a (i32x4.shr_u (i32x4.min_s (local.get $most) (i32x4.max_s (v128.const i32x4 0 0 0 0)
          (i32x4.sub (local.get $soft) (i32x4.abs (local.get $d))))) (i32.const 10)))
        ;; Each of a pixel's four bytes goes its $a parts in 256 toward the colour's.
        (local.set $b (i8x16.shuffle 8 9 8 9 8 9 8 9 12 13 12 13 12 13 12 13 (local.get $a) (local.get $a)))
        (local.set $a (i8x16.shuffle 0 1 0 1 0 1 0 1 4 5 4 5 4 5 4 5 (local.get $a) (local.get $a)))
        (local.set $v (v128.load (local.get $i)))
        (v128.store (local.get $i) (i8x16.narrow_i16x8_u
          (i16x8.shr_u (i16x8.add (local.get $half) (i16x8.add (i16x8.mul (local.get $c) (local.get $a))
            (i16x8.mul (i16x8.extend_low_i8x16_u (local.get $v)) (i16x8.sub (local.get $all) (local.get $a))))) (i32.const 8))
          (i16x8.shr_u (i16x8.add (local.get $half) (i16x8.add (i16x8.mul (local.get $c) (local.get $b))
            (i16x8.mul (i16x8.extend_high_i8x16_u (local.get $v)) (i16x8.sub (local.get $all) (local.get $b))))) (i32.const 8))))
        (local.set $d (i32x4.add (local.get $d) (local.get $on)))
        (local.set $i (i32.add (local.get $i) (i32.const 16)))
        (br_if $group (local.tee $k (i32.sub (local.get $k) (i32.const 1)))))
      (local.set $p (i32.add (local.get $p) (local.get $row)))
      (local.set $x (i32.add (local.get $x) (local.get $step)))
      (local.set $e (i32.add (local.get $e) (local.get $down)))
      (br_if $next (local.tee $rows (i32.sub (local.get $rows) (i32.const 1))))))
)`;

// ---- a small WebAssembly assembler ------------------------------------------

const TYPE = { i32: 0x7f, f32: 0x7d, v128: 0x7b };
const OP = {
  'local.get': 0x20, 'local.set': 0x21, 'local.tee': 0x22, 'br': 0x0c, 'br_if': 0x0d, 'select': 0x1b,
  'i32.load': 0x28, 'f32.load': 0x2a, 'i32.store': 0x36, 'f32.store': 0x38,
  'i32.eqz': 0x45, 'i32.lt_s': 0x48, 'i32.lt_u': 0x49, 'i32.ge_u': 0x4f, 'f32.lt': 0x5d, 'f32.le': 0x5f,
  'i32.ctz': 0x68, 'i32.add': 0x6a, 'i32.sub': 0x6b, 'i32.mul': 0x6c, 'i32.and': 0x71, 'i32.shl': 0x74, 'i32.shr_s': 0x75, 'i32.shr_u': 0x76,
  'f32.neg': 0x8c,
};
const SIMD = {
  'v128.load': 0x00, 'v128.load32_splat': 0x09, 'v128.store': 0x0b, 'v128.const': 0x0c, 'i8x16.shuffle': 0x0d,
  'i32x4.splat': 0x11, 'f32x4.splat': 0x13, 'f32x4.extract_lane': 0x1f, 'i32x4.eq': 0x37, 'i32x4.gt_s': 0x3b,
  'f32x4.lt': 0x43, 'f32x4.gt': 0x44, 'f32x4.le': 0x45, 'f32x4.ge': 0x46,
  'v128.and': 0x4e, 'v128.or': 0x50, 'v128.bitselect': 0x52, 'v128.any_true': 0x53, 'i8x16.narrow_i16x8_u': 0x66,
  'i16x8.extend_low_i8x16_u': 0x89, 'i16x8.extend_high_i8x16_u': 0x8a, 'i16x8.shr_u': 0x8d, 'i16x8.add': 0x8e, 'i16x8.sub': 0x91, 'i16x8.mul': 0x95,
  'i32x4.abs': 0xa0, 'i32x4.bitmask': 0xa4, 'i32x4.shl': 0xab, 'i32x4.shr_u': 0xad, 'i32x4.add': 0xae, 'i32x4.sub': 0xb1, 'i32x4.mul': 0xb5, 'i32x4.min_s': 0xb6, 'i32x4.max_s': 0xb8,
  'f32x4.abs': 0xe0, 'f32x4.sqrt': 0xe3, 'f32x4.add': 0xe4, 'f32x4.sub': 0xe5, 'f32x4.mul': 0xe6, 'f32x4.div': 0xe7, 'f32x4.pmin': 0xea, 'f32x4.pmax': 0xeb,
};
const MEMORY = new Set(['v128.load', 'v128.load32_splat', 'v128.store', 'i32.load', 'f32.load', 'i32.store', 'f32.store']);

function u32(n) { const b = []; do { let x = n & 127; n >>>= 7; if (n) x |= 128; b.push(x); } while (n); return b; }
function s32(n) { const b = []; for (;;) { const x = n & 127; n >>= 7; if ((n === 0 && !(x & 64)) || (n === -1 && x & 64)) { b.push(x); return b; } b.push(x | 128); } }
const f32 = (v) => [...new Uint8Array(new Float32Array([v === 'inf' ? Infinity : Number(v)]).buffer)];
const i32 = (v) => [...new Uint8Array(new Int32Array([Number(v)]).buffer)];
const vec = (items) => [...u32(items.length), ...items.flat()];
const section = (id, body) => [id, ...u32(body.length), ...body];
const name = (s) => [...u32(s.length), ...Buffer.from(s)];

function parse(text) {
  const tokens = text.replace(/;;.*$/gm, '').match(/"[^"]*"|[()]|[^\s()]+/g);
  let i = 0;
  const read = () => {
    if (tokens[i] !== '(') return tokens[i++];
    i++;
    const list = [];
    while (tokens[i] !== ')') {
      if (i >= tokens.length) throw new Error('a bracket is never closed');
      list.push(read());
    }
    i++;
    return list;
  };
  const all = read();
  if (i < tokens.length) throw new Error('text after the module: ' + tokens.slice(i, i + 4).join(' '));
  return all;
}

function assemble(text) {
  const [, imp, ...funcs] = parse(text);
  const types = [], exports = [], bodies = [];
  funcs.forEach((f, index) => {
    const names = {}, params = [], results = [], locals = [], code = [];
    let count = 0;
    const labels = [];
    const emit = (e) => {
      const [op, ...args] = e;
      if (op === 'loop' || op === 'block') {
        labels.push(args[0]);
        code.push(op === 'loop' ? 0x03 : 0x02, 0x40);
        args.slice(1).forEach(emit);
        code.push(0x0b);
        labels.pop();
        return;
      }
      if (op === 'if') { // (if (condition) (then ...))
        emit(args[0]);
        labels.push(null);
        code.push(0x04, 0x40);
        args[1].slice(1).forEach(emit);
        code.push(0x0b);
        labels.pop();
        return;
      }
      if (op === 'i32.const') { code.push(0x41, ...s32(Number(args[0]))); return; }
      if (op === 'f32.const') { code.push(0x43, ...f32(args[0])); return; }
      // Operands come first, immediates after the opcode.
      args.filter(Array.isArray).forEach(emit);
      const now = args.filter((a) => !Array.isArray(a));
      if (op in OP) code.push(OP[op]);
      else if (op in SIMD) code.push(0xfd, ...u32(SIMD[op]));
      else throw new Error('unknown instruction ' + op);
      if (op.startsWith('local.')) {
        if (!(now[0] in names)) throw new Error('unknown local ' + now[0]);
        code.push(...u32(names[now[0]]));
      } else if (op === 'br' || op === 'br_if') {
        const at = labels.lastIndexOf(now[0]);
        if (at < 0) throw new Error('unknown label ' + now[0]);
        code.push(...u32(labels.length - 1 - at));
      } else if (MEMORY.has(op)) code.push(2, ...u32(now[0] ? Number(now[0].slice('offset='.length)) : 0)); // 4-byte alignment
      else if (op === 'v128.const') now.slice(1).forEach((v) => code.push(...(now[0] === 'f32x4' ? f32 : i32)(v)));
      else if (op === 'i8x16.shuffle' || op === 'f32x4.extract_lane') now.forEach((v) => code.push(Number(v)));
    };
    for (const part of f.slice(1)) {
      if (part[0] === 'export') exports.push([...name(part[1].slice(1, -1)), 0, ...u32(index)]);
      else if (part[0] === 'param') { names[part[1]] = count++; params.push(TYPE[part[2]]); }
      else if (part[0] === 'result') results.push(TYPE[part[1]]);
      else if (part[0] === 'local') { names[part[1]] = count++; locals.push([1, TYPE[part[2]]]); }
      else emit(part);
    }
    types.push([0x60, ...vec(params), ...vec(results)]);
    const body = [...vec(locals), ...code, 0x0b];
    bodies.push([...u32(body.length), ...body]);
  });
  const mem = [...name(imp[1].slice(1, -1)), ...name(imp[2].slice(1, -1)), 2, 0, ...u32(Number(imp[3][1]))];
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vec(types)), ...section(2, vec([mem])), ...section(3, vec(funcs.map((f, i) => u32(i)))),
    ...section(7, vec(exports)), ...section(10, vec(bodies))]);
}

if (require.main === module) {
  const bytes = assemble(SOURCE);
  if (!WebAssembly.validate(bytes)) { new WebAssembly.Module(bytes); }
  const file = path.join(__dirname, 'js', 'kernel.js');
  const was = fs.readFileSync(file, 'utf8');
  const now = was.replace(/const WASM = '[^']*';/, () => `const WASM = '${bytes.toString('base64')}';`);
  if (now === was && !was.includes(bytes.toString('base64'))) throw new Error('js/kernel.js has no WASM line to fill in.');
  fs.writeFileSync(file, now);
  console.log(`js/kernel.js: ${bytes.length} bytes of WebAssembly`);
}
module.exports = { SOURCE, assemble };
