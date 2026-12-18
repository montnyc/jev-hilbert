;; hilbert.wat: noisy k-ary bisection along a Hilbert curve (ask/tell core).
;;
;; The host writes blob boxes, sets every parameter, calls init(), then loops:
;;   plan()  -> writes the next round's options into OPTS (which pieces to show, their crop, zoom, group)
;;   host renders the options, asks Jev, writes answers into ANS_PROB / ANS_V / ANS_NONE
;;   tell(calls) -> Bayes update, stop rule. 0 continue, 1 done, 2 cap hit, <0 error.
;; All decisions (what to ask, how to update, when to stop) live here. No imports.
;;
;; Names: blob = one icon; position = index in Hilbert order; piece = run [a,b) between two cuts;
;; option = a piece shown this round; group = the options that share one request.
;;
;; Error codes: -1 bad n / image size; -2 wrong call order; -3 more than K_MAX options;
;; -4 more than gMax groups needed; -5 answer out of range; -6 a group's answers sum to 0;
;; -7 posterior not finite or zero; -8 bad parameter; -9 bad blob box.
;;
;; A failed request: the host writes ANS_NONE[g] = -1 for that group. tell() then treats the group as
;; uninformative (no factor for anyone) and un-marks its new options, so the next plan() asks them again.
(module
  (memory (export "memory") 9)

  ;; ---- memory layout (byte offsets). The host reads them through the ptr_* getters. ----
  (global $PARAMS   i32 (i32.const 0))       ;; 32 x f64
  (global $BLOBS    i32 (i32.const 256))     ;; N_MAX x (i32 x0, y0, x1, y1), x1/y1 exclusive
  (global $HKEY     i32 (i32.const 131328))  ;; N_MAX x u32 Hilbert distance, by blob index
  (global $ORDER    i32 (i32.const 164096))  ;; N_MAX x i32: position -> blob index
  (global $W        i32 (i32.const 196864))  ;; N_MAX x f64 choice evidence, by position
  (global $P        i32 (i32.const 262400))  ;; N_MAX x f64 posterior, by position
  (global $VSUM     i32 (i32.const 327936))  ;; N_MAX x f64 sum of single-blob check scores
  (global $VCNT     i32 (i32.const 393472))  ;; N_MAX x i32 number of checks
  (global $CUT      i32 (i32.const 426240))  ;; N_MAX+1 bytes: 1 = a cut before this position
  (global $ASKED    i32 (i32.const 434440))  ;; N_MAX x i32: piece [a,b) was asked iff ASKED[a] == b
  (global $OPTS     i32 (i32.const 467208))  ;; K_MAX x STRIDE option records
  (global $ANS_PROB i32 (i32.const 481544))  ;; K_MAX x f64 choice probability per option
  (global $ANS_V    i32 (i32.const 483592))  ;; K_MAX x f64 check score per option, -1 = not asked
  (global $ANS_NONE i32 (i32.const 485640))  ;; G_MAX x f64 "none" probability per group
  (global $SCRATCH  i32 (i32.const 485704))  ;; N_MAX x i32
  (global $MARK     i32 (i32.const 518472))  ;; N_MAX bytes
  (global $N_MAX  i32 (i32.const 8192))
  (global $K_MAX  i32 (i32.const 256)) ;; options per round (all groups)
  (global $G_MAX  i32 (i32.const 8))
  ;; Option record, 56 bytes: +0 a, +4 b, +8 group, +12 flags, +16 x0, +20 y0, +24 x1, +28 y1 (crop rect,
  ;; x1/y1 exclusive), +32 outW, +36 outH (final image size), +40 sw, +44 sh (scaled crop size before
  ;; centered black padding), +48 zoom f64.
  ;; flags: bit0 single blob, bit1 re-ask (asked before this round), bit2 unfit (zoom below readable, or more
  ;; pixels than one request's budget), bit3 anchor.
  (global $STRIDE i32 (i32.const 56))

  ;; Parameter ids (the host sets each one before init):
  ;; 0 kMax  1 kConfirm  2 tokenBudget  3 pxPerToken  4 readablePx  5 maxIconPx  6 minSide  7 maxSide
  ;; 8 eps  9 pStop  10 pLead  11 vYes  12 maxRounds  13 maxCalls  14 gMax  15 padFrac  16 minPad  17 duelK

  ;; ---- state ----
  (global $n (mut i32) (i32.const 0))
  (global $imgW (mut i32) (i32.const 0))
  (global $imgH (mut i32) (i32.const 0))
  (global $inited (mut i32) (i32.const 0))
  (global $planned (mut i32) (i32.const 0))
  (global $medSide (mut f64) (f64.const 0))
  (global $pad (mut i32) (i32.const 0))
  (global $zRead (mut f64) (f64.const 0))
  (global $zMax (mut f64) (f64.const 0))
  (global $nOpts (mut i32) (i32.const 0))
  (global $nGroups (mut i32) (i32.const 0))
  (global $nNew (mut i32) (i32.const 0))
  (global $nUnread (mut i32) (i32.const 0))
  (global $totPx (mut f64) (f64.const 0))
  (global $pxBudget (mut f64) (f64.const 0))
  (global $rounds (mut i32) (i32.const 0))
  (global $anchor (mut i32) (i32.const -1))
  (global $kind (mut i32) (i32.const 0)) ;; last plan: 0 normal, 1 confirm, 2 duel

  ;; ---- small accessors ----
  (func $prm (param $id i32) (result f64)
    (f64.load (i32.add (global.get $PARAMS) (i32.shl (local.get $id) (i32.const 3)))))
  (func $prmi (param $id i32) (result i32)
    (i32.trunc_sat_f64_s (call $prm (local.get $id))))
  (func $blob (param $b i32) (result i32)
    (i32.add (global.get $BLOBS) (i32.shl (local.get $b) (i32.const 4))))
  (func $ord (param $pos i32) (result i32)
    (i32.load (i32.add (global.get $ORDER) (i32.shl (local.get $pos) (i32.const 2)))))
  (func $cut (param $i i32) (result i32)
    (i32.load8_u (i32.add (global.get $CUT) (local.get $i))))
  (func $setcut (param $i i32) (param $v i32)
    (i32.store8 (i32.add (global.get $CUT) (local.get $i)) (local.get $v)))
  (func $asked (param $a i32) (result i32)
    (i32.load (i32.add (global.get $ASKED) (i32.shl (local.get $a) (i32.const 2)))))
  (func $setasked (param $a i32) (param $b i32)
    (i32.store (i32.add (global.get $ASKED) (i32.shl (local.get $a) (i32.const 2))) (local.get $b)))
  (func $pp (param $i i32) (result i32) (i32.add (global.get $P) (i32.shl (local.get $i) (i32.const 3))))
  (func $wp (param $i i32) (result i32) (i32.add (global.get $W) (i32.shl (local.get $i) (i32.const 3))))
  (func $vsp (param $i i32) (result i32) (i32.add (global.get $VSUM) (i32.shl (local.get $i) (i32.const 3))))
  (func $vcp (param $i i32) (result i32) (i32.add (global.get $VCNT) (i32.shl (local.get $i) (i32.const 2))))
  (func $none (param $g i32) (result f64)
    (f64.load (i32.add (global.get $ANS_NONE) (i32.shl (local.get $g) (i32.const 3)))))
  (func $opt (param $j i32) (result i32) (i32.add (global.get $OPTS) (i32.mul (local.get $j) (global.get $STRIDE))))

  (func $piece_end (param $a i32) (result i32)
    (local $i i32)
    (local.set $i (i32.add (local.get $a) (i32.const 1)))
    (block $done (loop $l
      (br_if $done (call $cut (local.get $i)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (local.get $i))

  (func $single (param $i i32) (result i32)
    (i32.and (call $cut (local.get $i)) (call $cut (i32.add (local.get $i) (i32.const 1)))))

  (func $mass (param $a i32) (param $b i32) (result f64)
    (local $s f64)
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $a) (local.get $b)))
      (local.set $s (f64.add (local.get $s) (f64.load (call $pp (local.get $a)))))
      (local.set $a (i32.add (local.get $a) (i32.const 1)))
      (br $l)))
    (local.get $s))

  ;; mean check score of a position, or -1 if never checked
  (func $vbar (param $i i32) (result f64)
    (local $c i32)
    (local.set $c (i32.load (call $vcp (local.get $i))))
    (if (result f64) (i32.eqz (local.get $c))
      (then (f64.const -1))
      (else (f64.div (f64.load (call $vsp (local.get $i))) (f64.convert_i32_s (local.get $c))))))

  ;; argmax of P, lowest position on ties
  (func $leader (result i32)
    (local $i i32) (local $L i32) (local $best f64) (local $v f64)
    (local.set $best (f64.const -1))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (global.get $n)))
      (local.set $v (f64.load (call $pp (local.get $i))))
      (if (f64.gt (local.get $v) (local.get $best)) (then (local.set $best (local.get $v)) (local.set $L (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (local.get $L))

  ;; ---- Hilbert curve (order <= 16; d is an unsigned 32-bit value) ----
  (func $xy2d (export "hilbert_xy2d") (param $order i32) (param $x i32) (param $y i32) (result i32)
    (local $s i32) (local $rx i32) (local $ry i32) (local $d i32) (local $t i32)
    (local.set $s (i32.shr_u (i32.shl (i32.const 1) (local.get $order)) (i32.const 1)))
    (block $done (loop $l
      (br_if $done (i32.eqz (local.get $s)))
      (local.set $rx (i32.ne (i32.and (local.get $x) (local.get $s)) (i32.const 0)))
      (local.set $ry (i32.ne (i32.and (local.get $y) (local.get $s)) (i32.const 0)))
      (local.set $d (i32.add (local.get $d)
        (i32.mul (i32.mul (local.get $s) (local.get $s))
                 (i32.xor (i32.mul (i32.const 3) (local.get $rx)) (local.get $ry)))))
      (if (i32.eqz (local.get $ry)) (then
        (if (local.get $rx) (then
          (local.set $x (i32.sub (i32.sub (local.get $s) (i32.const 1)) (local.get $x)))
          (local.set $y (i32.sub (i32.sub (local.get $s) (i32.const 1)) (local.get $y)))))
        (local.set $t (local.get $x)) (local.set $x (local.get $y)) (local.set $y (local.get $t))))
      (local.set $s (i32.shr_u (local.get $s) (i32.const 1)))
      (br $l)))
    (local.get $d))

  (func (export "hilbert_d2xy") (param $order i32) (param $d i32) (result i64)
    (local $nn i32) (local $s i32) (local $rx i32) (local $ry i32) (local $t i32) (local $x i32) (local $y i32) (local $tmp i32)
    (local.set $nn (i32.shl (i32.const 1) (local.get $order)))
    (local.set $t (local.get $d))
    (local.set $s (i32.const 1))
    (block $done (loop $l
      (br_if $done (i32.ge_u (local.get $s) (local.get $nn)))
      (local.set $rx (i32.and (i32.const 1) (i32.shr_u (local.get $t) (i32.const 1))))
      (local.set $ry (i32.and (i32.const 1) (i32.xor (local.get $t) (local.get $rx))))
      (if (i32.eqz (local.get $ry)) (then
        (if (local.get $rx) (then
          (local.set $x (i32.sub (i32.sub (local.get $s) (i32.const 1)) (local.get $x)))
          (local.set $y (i32.sub (i32.sub (local.get $s) (i32.const 1)) (local.get $y)))))
        (local.set $tmp (local.get $x)) (local.set $x (local.get $y)) (local.set $y (local.get $tmp))))
      (local.set $x (i32.add (local.get $x) (i32.mul (local.get $s) (local.get $rx))))
      (local.set $y (i32.add (local.get $y) (i32.mul (local.get $s) (local.get $ry))))
      (local.set $t (i32.shr_u (local.get $t) (i32.const 2)))
      (local.set $s (i32.shl (local.get $s) (i32.const 1)))
      (br $l)))
    (i64.or (i64.shl (i64.extend_i32_u (local.get $x)) (i64.const 32)) (i64.extend_i32_u (local.get $y))))

  ;; ---- setup ----
  (func (export "set_param") (param $id i32) (param $v f64)
    (if (i32.ge_u (local.get $id) (i32.const 32)) (then unreachable))
    (f64.store (i32.add (global.get $PARAMS) (i32.shl (local.get $id) (i32.const 3))) (local.get $v)))
  (func (export "get_param") (param $id i32) (result f64)
    (if (i32.ge_u (local.get $id) (i32.const 32)) (then unreachable))
    (call $prm (local.get $id)))

  (func (export "init") (param $nb i32) (param $w i32) (param $h i32) (result i32)
    (local $i i32) (local $j i32) (local $b i32) (local $v i32) (local $u i32) (local $kv i32) (local $ku i32)
    (local $side f64) (local $cx f64) (local $cy f64) (local $gx i32) (local $gy i32) (local $bw i32) (local $bh i32)
    (global.set $inited (i32.const 0))
    (if (i32.or (i32.lt_s (local.get $nb) (i32.const 2)) (i32.gt_s (local.get $nb) (global.get $N_MAX)))
      (then (return (i32.const -1))))
    (if (i32.or (i32.lt_s (local.get $w) (i32.const 1)) (i32.lt_s (local.get $h) (i32.const 1)))
      (then (return (i32.const -1))))
    (global.set $n (local.get $nb)) (global.set $imgW (local.get $w)) (global.set $imgH (local.get $h))
    ;; validate boxes, and put each blob's longer side into SCRATCH
    (local.set $i (i32.const 0))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $nb)))
      (local.set $b (call $blob (local.get $i)))
      (local.set $bw (i32.sub (i32.load offset=8 (local.get $b)) (i32.load (local.get $b))))
      (local.set $bh (i32.sub (i32.load offset=12 (local.get $b)) (i32.load offset=4 (local.get $b))))
      (if (i32.or (i32.or (i32.lt_s (local.get $bw) (i32.const 1)) (i32.lt_s (local.get $bh) (i32.const 1)))
            (i32.or (i32.or (i32.lt_s (i32.load (local.get $b)) (i32.const 0)) (i32.lt_s (i32.load offset=4 (local.get $b)) (i32.const 0)))
                    (i32.or (i32.gt_s (i32.load offset=8 (local.get $b)) (local.get $w)) (i32.gt_s (i32.load offset=12 (local.get $b)) (local.get $h)))))
        (then (return (i32.const -9))))
      (i32.store (i32.add (global.get $SCRATCH) (i32.shl (local.get $i) (i32.const 2)))
        (select (local.get $bw) (local.get $bh) (i32.gt_s (local.get $bw) (local.get $bh))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; median longer side: insertion sort of SCRATCH, take element n/2 (upper median)
    (local.set $i (i32.const 1))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $nb)))
      (local.set $v (i32.load (i32.add (global.get $SCRATCH) (i32.shl (local.get $i) (i32.const 2)))))
      (local.set $j (i32.sub (local.get $i) (i32.const 1)))
      (block $ins (loop $m
        (br_if $ins (i32.lt_s (local.get $j) (i32.const 0)))
        (local.set $u (i32.load (i32.add (global.get $SCRATCH) (i32.shl (local.get $j) (i32.const 2)))))
        (br_if $ins (i32.le_s (local.get $u) (local.get $v)))
        (i32.store (i32.add (global.get $SCRATCH) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 2))) (local.get $u))
        (local.set $j (i32.sub (local.get $j) (i32.const 1)))
        (br $m)))
      (i32.store (i32.add (global.get $SCRATCH) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 2))) (local.get $v))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (global.set $medSide (f64.convert_i32_s
      (i32.load (i32.add (global.get $SCRATCH) (i32.shl (i32.shr_u (local.get $nb) (i32.const 1)) (i32.const 2))))))
    ;; derived sizes (from the image's own blob statistics)
    (global.set $pad (i32.trunc_sat_f64_s (f64.max (call $prm (i32.const 16))
      (f64.nearest (f64.mul (call $prm (i32.const 15)) (global.get $medSide))))))
    (global.set $zRead (f64.div (call $prm (i32.const 4)) (global.get $medSide)))
    (global.set $zMax (f64.max (global.get $zRead) (f64.div (call $prm (i32.const 5)) (global.get $medSide))))
    ;; Hilbert keys on the square of side max(W, H), order 16
    (local.set $side (f64.convert_i32_s (select (local.get $w) (local.get $h) (i32.gt_s (local.get $w) (local.get $h)))))
    (local.set $i (i32.const 0))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $nb)))
      (local.set $b (call $blob (local.get $i)))
      (local.set $cx (f64.mul (f64.const 0.5) (f64.convert_i32_s (i32.add (i32.load (local.get $b)) (i32.load offset=8 (local.get $b))))))
      (local.set $cy (f64.mul (f64.const 0.5) (f64.convert_i32_s (i32.add (i32.load offset=4 (local.get $b)) (i32.load offset=12 (local.get $b))))))
      (local.set $gx (i32.trunc_sat_f64_s (f64.min (f64.const 65535) (f64.div (f64.mul (local.get $cx) (f64.const 65535)) (local.get $side)))))
      (local.set $gy (i32.trunc_sat_f64_s (f64.min (f64.const 65535) (f64.div (f64.mul (local.get $cy) (f64.const 65535)) (local.get $side)))))
      (i32.store (i32.add (global.get $HKEY) (i32.shl (local.get $i) (i32.const 2)))
        (call $xy2d (i32.const 16) (local.get $gx) (local.get $gy)))
      (i32.store (i32.add (global.get $ORDER) (i32.shl (local.get $i) (i32.const 2))) (local.get $i))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; stable insertion sort of ORDER by unsigned key (ties keep blob index order)
    (local.set $i (i32.const 1))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $nb)))
      (local.set $v (call $ord (local.get $i)))
      (local.set $kv (i32.load (i32.add (global.get $HKEY) (i32.shl (local.get $v) (i32.const 2)))))
      (local.set $j (i32.sub (local.get $i) (i32.const 1)))
      (block $ins (loop $m
        (br_if $ins (i32.lt_s (local.get $j) (i32.const 0)))
        (local.set $u (call $ord (local.get $j)))
        (local.set $ku (i32.load (i32.add (global.get $HKEY) (i32.shl (local.get $u) (i32.const 2)))))
        (br_if $ins (i32.le_u (local.get $ku) (local.get $kv)))
        (i32.store (i32.add (global.get $ORDER) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 2))) (local.get $u))
        (local.set $j (i32.sub (local.get $j) (i32.const 1)))
        (br $m)))
      (i32.store (i32.add (global.get $ORDER) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 2))) (local.get $v))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; flat posterior, no cuts inside, nothing asked
    (local.set $i (i32.const 0))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $nb)))
      (f64.store (call $wp (local.get $i)) (f64.const 1))
      (f64.store (call $pp (local.get $i)) (f64.div (f64.const 1) (f64.convert_i32_s (local.get $nb))))
      (f64.store (call $vsp (local.get $i)) (f64.const 0))
      (i32.store (call $vcp (local.get $i)) (i32.const 0))
      (call $setasked (local.get $i) (i32.const -1))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (memory.fill (global.get $CUT) (i32.const 0) (i32.add (local.get $nb) (i32.const 1)))
    (call $setcut (i32.const 0) (i32.const 1))
    (call $setcut (local.get $nb) (i32.const 1))
    (global.set $rounds (i32.const 0))
    (global.set $nOpts (i32.const 0))
    (global.set $nGroups (i32.const 0))
    (global.set $planned (i32.const 0))
    (global.set $anchor (i32.const -1))
    (global.set $inited (i32.const 1))
    (i32.const 0))

  ;; ---- geometry of one option: crop rect, zoom, output size. Returns output pixels. ----
  (func $geom (param $o i32) (param $a i32) (param $b i32) (result f64)
    (local $i i32) (local $bp i32) (local $x0 i32) (local $y0 i32) (local $x1 i32) (local $y1 i32)
    (local $rw f64) (local $rh f64) (local $z f64) (local $sw i32) (local $sh i32) (local $ow i32) (local $oh i32)
    (local $minSide f64) (local $maxSide f64)
    (local.set $x0 (i32.const 0x7fffffff)) (local.set $y0 (i32.const 0x7fffffff))
    (local.set $x1 (i32.const -1)) (local.set $y1 (i32.const -1))
    (local.set $i (local.get $a))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $b)))
      (local.set $bp (call $blob (call $ord (local.get $i))))
      (if (i32.lt_s (i32.load (local.get $bp)) (local.get $x0)) (then (local.set $x0 (i32.load (local.get $bp)))))
      (if (i32.lt_s (i32.load offset=4 (local.get $bp)) (local.get $y0)) (then (local.set $y0 (i32.load offset=4 (local.get $bp)))))
      (if (i32.gt_s (i32.load offset=8 (local.get $bp)) (local.get $x1)) (then (local.set $x1 (i32.load offset=8 (local.get $bp)))))
      (if (i32.gt_s (i32.load offset=12 (local.get $bp)) (local.get $y1)) (then (local.set $y1 (i32.load offset=12 (local.get $bp)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (local.set $x0 (i32.sub (local.get $x0) (global.get $pad)))
    (local.set $y0 (i32.sub (local.get $y0) (global.get $pad)))
    (local.set $x1 (i32.add (local.get $x1) (global.get $pad)))
    (local.set $y1 (i32.add (local.get $y1) (global.get $pad)))
    (if (i32.lt_s (local.get $x0) (i32.const 0)) (then (local.set $x0 (i32.const 0))))
    (if (i32.lt_s (local.get $y0) (i32.const 0)) (then (local.set $y0 (i32.const 0))))
    (if (i32.gt_s (local.get $x1) (global.get $imgW)) (then (local.set $x1 (global.get $imgW))))
    (if (i32.gt_s (local.get $y1) (global.get $imgH)) (then (local.set $y1 (global.get $imgH))))
    (local.set $rw (f64.convert_i32_s (i32.sub (local.get $x1) (local.get $x0))))
    (local.set $rh (f64.convert_i32_s (i32.sub (local.get $y1) (local.get $y0))))
    (local.set $minSide (call $prm (i32.const 6)))
    (local.set $maxSide (call $prm (i32.const 7)))
    ;; zoom = min(zMax, max(zRead, minSide / min(rw, rh)), maxSide / max(rw, rh))
    (local.set $z (f64.max (global.get $zRead) (f64.div (local.get $minSide) (f64.min (local.get $rw) (local.get $rh)))))
    (local.set $z (f64.min (local.get $z) (global.get $zMax)))
    (local.set $z (f64.min (local.get $z) (f64.div (local.get $maxSide) (f64.max (local.get $rw) (local.get $rh)))))
    (local.set $sw (i32.trunc_sat_f64_s (f64.min (local.get $maxSide) (f64.max (f64.const 1) (f64.nearest (f64.mul (local.get $rw) (local.get $z)))))))
    (local.set $sh (i32.trunc_sat_f64_s (f64.min (local.get $maxSide) (f64.max (f64.const 1) (f64.nearest (f64.mul (local.get $rh) (local.get $z)))))))
    (local.set $ow (i32.trunc_sat_f64_s (f64.max (local.get $minSide) (f64.convert_i32_s (local.get $sw)))))
    (local.set $oh (i32.trunc_sat_f64_s (f64.max (local.get $minSide) (f64.convert_i32_s (local.get $sh)))))
    (i32.store offset=16 (local.get $o) (local.get $x0))
    (i32.store offset=20 (local.get $o) (local.get $y0))
    (i32.store offset=24 (local.get $o) (local.get $x1))
    (i32.store offset=28 (local.get $o) (local.get $y1))
    (i32.store offset=32 (local.get $o) (local.get $ow))
    (i32.store offset=36 (local.get $o) (local.get $oh))
    (i32.store offset=40 (local.get $o) (local.get $sw))
    (i32.store offset=44 (local.get $o) (local.get $sh))
    (f64.store offset=48 (local.get $o) (local.get $z))
    (if (f64.lt (local.get $z) (f64.mul (global.get $zRead) (f64.const 0.999999)))
      (then (i32.store offset=12 (local.get $o) (i32.or (i32.load offset=12 (local.get $o)) (i32.const 4)))))
    (f64.mul (f64.convert_i32_s (local.get $ow)) (f64.convert_i32_s (local.get $oh))))

  (func $add_opt (param $j i32) (param $a i32) (param $b i32) (param $flags i32)
    (local $o i32) (local $px f64)
    (local.set $o (call $opt (local.get $j)))
    (i32.store (local.get $o) (local.get $a))
    (i32.store offset=4 (local.get $o) (local.get $b))
    (i32.store offset=8 (local.get $o) (i32.const 0))
    (i32.store offset=12 (local.get $o)
      (i32.or (local.get $flags) (i32.eq (i32.sub (local.get $b) (local.get $a)) (i32.const 1))))
    (local.set $px (call $geom (local.get $o) (local.get $a) (local.get $b)))
    ;; a piece too big for one request also counts as unfit (phase A splits it)
    (if (f64.gt (local.get $px) (global.get $pxBudget))
      (then (i32.store offset=12 (local.get $o) (i32.or (i32.load offset=12 (local.get $o)) (i32.const 4)))))
    (global.set $totPx (f64.add (global.get $totPx) (local.get $px)))
    (if (i32.and (i32.load offset=12 (local.get $o)) (i32.const 4))
      (then (global.set $nUnread (i32.add (global.get $nUnread) (i32.const 1))))))

  ;; Options = every piece not yet asked, plus the anchor. Returns count or -3.
  (func $collect (result i32)
    (local $a i32) (local $b i32) (local $k i32)
    (global.set $totPx (f64.const 0)) (global.set $nUnread (i32.const 0)) (global.set $nNew (i32.const 0))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $a) (global.get $n)))
      (local.set $b (call $piece_end (local.get $a)))
      (if (i32.ne (call $asked (local.get $a)) (local.get $b)) (then
        (if (i32.ge_s (local.get $k) (global.get $K_MAX)) (then (global.set $nOpts (local.get $k)) (return (i32.const -3))))
        (call $add_opt (local.get $k) (local.get $a) (local.get $b) (i32.const 0))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))))
      (local.set $a (local.get $b))
      (br $l)))
    (global.set $nNew (local.get $k))
    (if (i32.ge_s (global.get $anchor) (i32.const 0)) (then
      (if (i32.eq (call $asked (global.get $anchor)) (i32.add (global.get $anchor) (i32.const 1))) (then
        (if (i32.ge_s (local.get $k) (global.get $K_MAX)) (then (global.set $nOpts (local.get $k)) (return (i32.const -3))))
        (call $add_opt (local.get $k) (global.get $anchor) (i32.add (global.get $anchor) (i32.const 1)) (i32.const 10))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))))))
    (global.set $nOpts (local.get $k))
    (local.get $k))

  ;; Cut piece [a,b) at its posterior median. Returns the cut position.
  (func $split (param $a i32) (param $b i32) (result i32)
    (local $m i32) (local $i i32) (local $mass f64) (local $acc f64) (local $half f64)
    (local.set $m (i32.add (local.get $a) (i32.shr_u (i32.sub (local.get $b) (local.get $a)) (i32.const 1))))
    (local.set $mass (call $mass (local.get $a) (local.get $b)))
    (if (f64.gt (local.get $mass) (f64.const 0)) (then
      (local.set $half (f64.mul (local.get $mass) (f64.const 0.5)))
      (local.set $i (local.get $a))
      (block $done (loop $l
        (br_if $done (i32.ge_s (local.get $i) (local.get $b)))
        (local.set $acc (f64.add (local.get $acc) (f64.load (call $pp (local.get $i)))))
        (if (f64.ge (local.get $acc) (local.get $half)) (then
          (local.set $m (i32.add (local.get $i) (i32.const 1)))
          (br $done)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l)))))
    (if (i32.le_s (local.get $m) (local.get $a)) (then (local.set $m (i32.add (local.get $a) (i32.const 1)))))
    (if (i32.ge_s (local.get $m) (local.get $b)) (then (local.set $m (i32.sub (local.get $b) (i32.const 1)))))
    (call $setcut (local.get $m) (i32.const 1))
    (local.get $m))

  (func (export "plan") (result i32)
    (local $K i32) (local $gMax i32) (local $i i32) (local $j i32) (local $k i32) (local $L i32) (local $a i32) (local $b i32)
    (local $best f64) (local $v f64) (local $ba i32) (local $bb i32) (local $m i32) (local $o i32) (local $g i32)
    (local $acc f64) (local $px f64) (local $nPrev i32) (local $gNeed i32) (local $kB i32) (local $budgetB f64) (local $cnt i32)
    (if (i32.eqz (global.get $inited)) (then (return (i32.const -2))))
    (if (global.get $planned) (then (return (i32.const -2))))
    (local.set $K (call $prmi (i32.const 0)))
    (local.set $gMax (call $prmi (i32.const 14)))
    (if (i32.or (i32.lt_s (local.get $K) (i32.const 2)) (i32.gt_s (local.get $K) (global.get $K_MAX))) (then (return (i32.const -8))))
    (if (i32.or (i32.lt_s (local.get $gMax) (i32.const 1)) (i32.gt_s (local.get $gMax) (global.get $G_MAX))) (then (return (i32.const -8))))
    (global.set $pxBudget (f64.mul (call $prm (i32.const 2)) (call $prm (i32.const 3))))
    (if (i32.eqz (f64.gt (global.get $pxBudget) (f64.const 0))) (then (return (i32.const -8))))
    (global.set $kind (i32.const 0))
    ;; anchor: the asked single-blob piece with the largest posterior among those whose mean check is
    ;; >= vYes. A candidate Jev itself rates "probably not it" is not re-shown: choice is relative, so
    ;; re-showing it against rivals that lack the target would keep inflating it.
    (global.set $anchor (i32.const -1))
    (local.set $best (f64.const -1))
    (local.set $i (i32.const 0))
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (global.get $n)))
      (if (i32.and (call $single (local.get $i)) (f64.ge (call $vbar (local.get $i)) (call $prm (i32.const 11)))) (then
        (if (i32.eq (call $asked (local.get $i)) (i32.add (local.get $i) (i32.const 1))) (then
          (local.set $v (f64.load (call $pp (local.get $i))))
          (if (f64.gt (local.get $v) (local.get $best)) (then (local.set $best (local.get $v)) (global.set $anchor (local.get $i))))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; confirm round: the leader is a checked single blob that Jev leans yes on and that holds >= pLead
    (local.set $L (call $leader))
    (if (call $single (local.get $L)) (then
      (if (i32.gt_s (i32.load (call $vcp (local.get $L))) (i32.const 0)) (then
        (if (i32.and (f64.ge (call $vbar (local.get $L)) (call $prm (i32.const 11)))
                     (f64.ge (f64.load (call $pp (local.get $L))) (call $prm (i32.const 10)))) (then
          (local.set $K (call $prmi (i32.const 1)))
          (if (i32.or (i32.lt_s (local.get $K) (i32.const 2)) (i32.gt_s (local.get $K) (global.get $K_MAX))) (then (return (i32.const -8))))
          (global.set $pxBudget (f64.div (global.get $pxBudget) (f64.const 3)))
          (global.set $kind (i32.const 1))))))))
    ;; phase A: every option must be fit: readable (zoom >= zRead) and within one request's pixel budget.
    ;; Split the heaviest unfit piece of 2+ blobs.
    (block $doneA (loop $lA
      (local.set $k (call $collect))
      (if (i32.lt_s (local.get $k) (i32.const 0)) (then (return (local.get $k))))
      (br_if $doneA (i32.eqz (global.get $nUnread)))
      (local.set $best (f64.const -1)) (local.set $ba (i32.const -1))
      (local.set $j (i32.const 0))
      (block $d2 (loop $l2
        (br_if $d2 (i32.ge_s (local.get $j) (local.get $k)))
        (local.set $o (call $opt (local.get $j)))
        (if (i32.and (i32.load offset=12 (local.get $o)) (i32.const 4)) (then
          (local.set $a (i32.load (local.get $o))) (local.set $b (i32.load offset=4 (local.get $o)))
          (if (i32.ge_s (i32.sub (local.get $b) (local.get $a)) (i32.const 2)) (then
            (local.set $v (call $mass (local.get $a) (local.get $b)))
            (if (f64.gt (local.get $v) (local.get $best)) (then
              (local.set $best (local.get $v)) (local.set $ba (local.get $a)) (local.set $bb (local.get $b))))))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $l2)))
      (br_if $doneA (i32.lt_s (local.get $ba) (i32.const 0)))
      (drop (call $split (local.get $ba) (local.get $bb)))
      (br $lA)))
    ;; Requests this round: gNeed = ceil(pixels / budget) after phase A. If one request is not enough
    ;; (a large image), allow twice the minimum (at most gMax): phase A's pieces are as large as Jev's side
    ;; limit allows, and splitting them into readable small pieces costs extra pixels (padding, min side).
    ;; Phase B then gets gNeed x K options and gNeed x budget pixels (10% packing slack), so each request
    ;; still holds up to K small pieces instead of a few huge ones.
    (local.set $gNeed (i32.trunc_sat_f64_s (f64.ceil (f64.div (global.get $totPx) (global.get $pxBudget)))))
    (if (i32.lt_s (local.get $gNeed) (i32.const 1)) (then (local.set $gNeed (i32.const 1))))
    (if (i32.gt_s (local.get $gNeed) (local.get $gMax)) (then (return (i32.const -4))))
    (if (i32.gt_s (local.get $gNeed) (i32.const 1)) (then
      (local.set $gNeed (i32.shl (local.get $gNeed) (i32.const 1)))
      (if (i32.gt_s (local.get $gNeed) (local.get $gMax)) (then (local.set $gNeed (local.get $gMax))))))
    (local.set $kB (i32.mul (local.get $K) (local.get $gNeed)))
    (if (i32.gt_s (local.get $kB) (global.get $K_MAX)) (then (local.set $kB (global.get $K_MAX))))
    (local.set $budgetB (if (result f64) (i32.gt_s (local.get $gNeed) (i32.const 1))
      (then (f64.mul (f64.mul (global.get $pxBudget) (f64.convert_i32_s (local.get $gNeed))) (f64.const 0.9)))
      (else (global.get $pxBudget))))
    ;; phase B: halve the heaviest piece (2+ positions) until kB options or the pixel budget is reached
    (block $doneB (loop $lB
      (local.set $nPrev (call $collect))
      (br_if $doneB (i32.ge_s (local.get $nPrev) (local.get $kB)))
      (local.set $best (f64.const -1)) (local.set $ba (i32.const -1))
      (local.set $a (i32.const 0))
      (block $d3 (loop $l3
        (br_if $d3 (i32.ge_s (local.get $a) (global.get $n)))
        (local.set $b (call $piece_end (local.get $a)))
        (if (i32.ge_s (i32.sub (local.get $b) (local.get $a)) (i32.const 2)) (then
          (local.set $v (call $mass (local.get $a) (local.get $b)))
          (if (f64.gt (local.get $v) (local.get $best)) (then
            (local.set $best (local.get $v)) (local.set $ba (local.get $a)) (local.set $bb (local.get $b))))))
        (local.set $a (local.get $b))
        (br $l3)))
      (br_if $doneB (i32.lt_s (local.get $ba) (i32.const 0)))
      (local.set $m (call $split (local.get $ba) (local.get $bb)))
      (local.set $k (call $collect))
      (if (i32.or (i32.or (i32.lt_s (local.get $k) (i32.const 0)) (i32.gt_s (local.get $k) (local.get $kB)))
                  (i32.and (f64.gt (global.get $totPx) (local.get $budgetB)) (i32.ge_s (local.get $nPrev) (i32.const 2))))
        (then
          (call $setcut (local.get $m) (i32.const 0))
          (drop (call $collect))
          (br $doneB)))
      (br $lB)))
    ;; duel: nothing new to ask (every piece is a single asked blob): re-ask the heaviest pieces
    (if (i32.eqz (global.get $nNew)) (then
      (local.set $k (call $prmi (i32.const 17)))
      (if (i32.gt_s (local.get $k) (local.get $K)) (then (local.set $k (local.get $K))))
      (if (i32.lt_s (local.get $k) (i32.const 2)) (then (return (i32.const -8))))
      (memory.fill (global.get $MARK) (i32.const 0) (global.get $n))
      (global.set $totPx (f64.const 0)) (global.set $nUnread (i32.const 0))
      (local.set $j (i32.const 0))
      (block $dd (loop $ld
        (br_if $dd (i32.ge_s (local.get $j) (local.get $k)))
        (local.set $best (f64.const -1)) (local.set $ba (i32.const -1))
        (local.set $a (i32.const 0))
        (block $d4 (loop $l4
          (br_if $d4 (i32.ge_s (local.get $a) (global.get $n)))
          (local.set $b (call $piece_end (local.get $a)))
          (if (i32.eqz (i32.load8_u (i32.add (global.get $MARK) (local.get $a)))) (then
            (local.set $v (call $mass (local.get $a) (local.get $b)))
            (if (f64.gt (local.get $v) (local.get $best)) (then
              (local.set $best (local.get $v)) (local.set $ba (local.get $a)) (local.set $bb (local.get $b))))))
          (local.set $a (local.get $b))
          (br $l4)))
        (br_if $dd (i32.lt_s (local.get $ba) (i32.const 0)))
        (i32.store8 (i32.add (global.get $MARK) (local.get $ba)) (i32.const 1))
        (call $add_opt (local.get $j) (local.get $ba) (local.get $bb) (i32.const 2))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $ld)))
      (global.set $nOpts (local.get $j))
      (global.set $kind (i32.const 2))))
    (if (i32.eqz (global.get $nOpts)) (then (return (i32.const -2))))
    ;; groups: one request if the options fit the pixel budget and K, else fill requests in Hilbert order
    ;; (a new request starts when the next option would pass the budget or the request already has K)
    (local.set $g (i32.const 0)) (local.set $acc (f64.const 0)) (local.set $cnt (i32.const 0))
    (local.set $j (i32.const 0))
    (block $dg (loop $lg
      (br_if $dg (i32.ge_s (local.get $j) (global.get $nOpts)))
      (local.set $o (call $opt (local.get $j)))
      (local.set $px (f64.mul (f64.convert_i32_s (i32.load offset=32 (local.get $o))) (f64.convert_i32_s (i32.load offset=36 (local.get $o)))))
      (if (i32.or (i32.ge_s (local.get $cnt) (local.get $K))
                  (i32.and (f64.gt (local.get $acc) (f64.const 0))
                           (f64.gt (f64.add (local.get $acc) (local.get $px)) (global.get $pxBudget))))
        (then (local.set $g (i32.add (local.get $g) (i32.const 1))) (local.set $acc (f64.const 0)) (local.set $cnt (i32.const 0))))
      (if (i32.ge_s (local.get $g) (local.get $gMax)) (then (return (i32.const -4))))
      (i32.store offset=8 (local.get $o) (local.get $g))
      (local.set $acc (f64.add (local.get $acc) (local.get $px)))
      (local.set $cnt (i32.add (local.get $cnt) (i32.const 1)))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $lg)))
    (global.set $nGroups (i32.add (local.get $g) (i32.const 1)))
    ;; mark asked; clear the answer area so a missing answer reads as 0 / not checked
    (local.set $j (i32.const 0))
    (block $dm (loop $lm
      (br_if $dm (i32.ge_s (local.get $j) (global.get $nOpts)))
      (local.set $o (call $opt (local.get $j)))
      (call $setasked (i32.load (local.get $o)) (i32.load offset=4 (local.get $o)))
      (f64.store (i32.add (global.get $ANS_PROB) (i32.shl (local.get $j) (i32.const 3))) (f64.const 0))
      (f64.store (i32.add (global.get $ANS_V) (i32.shl (local.get $j) (i32.const 3))) (f64.const -1))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $lm)))
    (local.set $g (i32.const 0))
    (block $dn (loop $ln
      (br_if $dn (i32.ge_s (local.get $g) (global.get $G_MAX)))
      (f64.store (i32.add (global.get $ANS_NONE) (i32.shl (local.get $g) (i32.const 3))) (f64.const 0))
      (local.set $g (i32.add (local.get $g) (i32.const 1)))
      (br $ln)))
    (global.set $rounds (i32.add (global.get $rounds) (i32.const 1)))
    (global.set $planned (i32.const 1))
    (global.get $nOpts))

  (func $capped (param $calls i32) (result i32)
    (i32.or (i32.ge_s (global.get $rounds) (call $prmi (i32.const 12)))
            (i32.ge_s (local.get $calls) (call $prmi (i32.const 13)))))

  (func (export "tell") (param $calls i32) (result i32)
    (local $j i32) (local $g i32) (local $i i32) (local $o i32) (local $a i32) (local $b i32) (local $flags i32)
    (local $eps f64) (local $p f64) (local $v f64) (local $s f64) (local $prodNone f64) (local $f f64)
    (local $Z f64) (local $vb f64) (local $vf f64) (local $inv f64) (local $L i32)
    (if (i32.eqz (global.get $planned)) (then (return (i32.const -2))))
    (local.set $eps (call $prm (i32.const 8)))
    ;; validate answers
    (local.set $j (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $j) (global.get $nOpts)))
      (local.set $p (f64.load (i32.add (global.get $ANS_PROB) (i32.shl (local.get $j) (i32.const 3)))))
      (if (i32.eqz (i32.and (f64.ge (local.get $p) (f64.const 0)) (f64.le (local.get $p) (f64.const 1)))) (then (return (i32.const -5))))
      (local.set $v (f64.load (i32.add (global.get $ANS_V) (i32.shl (local.get $j) (i32.const 3)))))
      (if (f64.ne (local.get $v) (f64.const -1)) (then
        (if (i32.eqz (i32.and (f64.ge (local.get $v) (f64.const 0)) (f64.le (local.get $v) (f64.const 1)))) (then (return (i32.const -5))))))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $l)))
    (local.set $prodNone (f64.const 1))
    (local.set $g (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $g) (global.get $nGroups)))
      (local.set $p (call $none (local.get $g)))
      (block $grp
      (br_if $grp (f64.eq (local.get $p) (f64.const -1))) ;; failed request: no evidence from this group
      (if (i32.eqz (i32.and (f64.ge (local.get $p) (f64.const 0)) (f64.le (local.get $p) (f64.const 1)))) (then (return (i32.const -5))))
      (local.set $s (local.get $p))
      (local.set $j (i32.const 0))
      (block $d2 (loop $l2
        (br_if $d2 (i32.ge_s (local.get $j) (global.get $nOpts)))
        (if (i32.eq (i32.load offset=8 (call $opt (local.get $j))) (local.get $g)) (then
          (local.set $s (f64.add (local.get $s) (f64.load (i32.add (global.get $ANS_PROB) (i32.shl (local.get $j) (i32.const 3))))))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $l2)))
      (if (i32.eqz (f64.gt (local.get $s) (f64.const 0))) (then (return (i32.const -6))))
      (local.set $prodNone (f64.mul (local.get $prodNone) (f64.max (local.get $eps) (local.get $p)))))
      (local.set $g (i32.add (local.get $g) (i32.const 1)))
      (br $l)))
    ;; W *= product of every group's "none" (a position not shown in a group takes that group's none) ...
    (local.set $i (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (global.get $n)))
      (f64.store (call $wp (local.get $i)) (f64.mul (f64.load (call $wp (local.get $i))) (local.get $prodNone)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; ... and a position shown in option j of group g swaps that group's none for max(eps, prob_j).
    ;; A re-shown anchor multiplies its factor in again. Repeats are not independent for a decoy, so only a blob
    ;; with mean check >= vYes can be the anchor. Repeats are what drain mass left on asked pieces that are not re-shown.
    (local.set $j (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $j) (global.get $nOpts)))
      (local.set $o (call $opt (local.get $j)))
      (local.set $a (i32.load (local.get $o))) (local.set $b (i32.load offset=4 (local.get $o)))
      (local.set $flags (i32.load offset=12 (local.get $o)))
      (local.set $s (call $none (i32.load offset=8 (local.get $o))))
      (block $skip
      (if (f64.eq (local.get $s) (f64.const -1)) (then
        ;; failed request: ask this piece again next round (a re-ask keeps the mark it already had)
        (if (i32.eqz (i32.and (local.get $flags) (i32.const 2)))
          (then (call $setasked (local.get $a) (i32.const -1))))
        (br $skip)))
      (local.set $p (f64.load (i32.add (global.get $ANS_PROB) (i32.shl (local.get $j) (i32.const 3)))))
      (local.set $f (f64.div (f64.max (local.get $eps) (local.get $p)) (f64.max (local.get $eps) (local.get $s))))
      (local.set $i (local.get $a))
      (block $d2 (loop $l2
        (br_if $d2 (i32.ge_s (local.get $i) (local.get $b)))
        (f64.store (call $wp (local.get $i)) (f64.mul (f64.load (call $wp (local.get $i))) (local.get $f)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l2)))
      ;; single-blob check: averaged (a decoy's error is systematic, so repeats are not independent)
      (local.set $v (f64.load (i32.add (global.get $ANS_V) (i32.shl (local.get $j) (i32.const 3)))))
      (if (i32.and (i32.and (local.get $flags) (i32.const 1)) (f64.ge (local.get $v) (f64.const 0))) (then
        (f64.store (call $vsp (local.get $a)) (f64.add (f64.load (call $vsp (local.get $a)))
          (f64.min (f64.sub (f64.const 1) (local.get $eps)) (f64.max (local.get $eps) (local.get $v)))))
        (i32.store (call $vcp (local.get $a)) (i32.add (i32.load (call $vcp (local.get $a))) (i32.const 1))))))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $l)))
    ;; P = W * check odds, normalized
    (local.set $i (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (global.get $n)))
      (local.set $vb (call $vbar (local.get $i)))
      (local.set $vf (if (result f64) (f64.lt (local.get $vb) (f64.const 0)) (then (f64.const 1))
        (else (f64.div (local.get $vb) (f64.sub (f64.const 1) (local.get $vb))))))
      (local.set $p (f64.mul (f64.load (call $wp (local.get $i))) (local.get $vf)))
      (f64.store (call $pp (local.get $i)) (local.get $p))
      (local.set $Z (f64.add (local.get $Z) (local.get $p)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (if (i32.eqz (i32.and (f64.gt (local.get $Z) (f64.const 0)) (f64.eq (f64.sub (local.get $Z) (local.get $Z)) (f64.const 0))))
      (then (return (i32.const -7))))
    (local.set $inv (f64.div (f64.const 1) (local.get $Z)))
    (local.set $i (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (global.get $n)))
      (f64.store (call $pp (local.get $i)) (f64.mul (f64.load (call $pp (local.get $i))) (local.get $inv)))
      (f64.store (call $wp (local.get $i)) (f64.mul (f64.load (call $wp (local.get $i))) (local.get $inv)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (global.set $planned (i32.const 0))
    ;; stop rule
    (local.set $L (call $leader))
    (if (call $single (local.get $L)) (then
      (if (i32.gt_s (i32.load (call $vcp (local.get $L))) (i32.const 0)) (then
        (if (i32.and (f64.ge (call $vbar (local.get $L)) (call $prm (i32.const 11)))
                     (f64.ge (f64.load (call $pp (local.get $L))) (call $prm (i32.const 9))))
          (then (return (i32.const 1))))))))
    (if (call $capped (local.get $calls)) (then (return (i32.const 2))))
    (i32.const 0))

  ;; A request failed with "too many tokens": shrink the budget 0.7x, un-mark this round's new options
  ;; (the cuts stay) so the next plan() asks them again in smaller requests.
  (func (export "tell_fail") (param $reason i32) (param $calls i32) (result i32)
    (local $j i32) (local $o i32)
    (if (i32.eqz (global.get $planned)) (then (return (i32.const -2))))
    (if (i32.eq (local.get $reason) (i32.const 1)) (then
      (f64.store (i32.add (global.get $PARAMS) (i32.const 16)) (f64.mul (call $prm (i32.const 2)) (f64.const 0.7)))))
    (local.set $j (i32.const 0))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $j) (global.get $nOpts)))
      (local.set $o (call $opt (local.get $j)))
      (if (i32.eqz (i32.and (i32.load offset=12 (local.get $o)) (i32.const 2)))
        (then (call $setasked (i32.load (local.get $o)) (i32.const -1))))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $l)))
    (global.set $planned (i32.const 0))
    (if (call $capped (local.get $calls)) (then (return (i32.const 2))))
    (i32.const 0))

  ;; ---- getters ----
  (func (export "ptr_params") (result i32) (global.get $PARAMS))
  (func (export "ptr_blobs") (result i32) (global.get $BLOBS))
  (func (export "ptr_hkey") (result i32) (global.get $HKEY))
  (func (export "ptr_order") (result i32) (global.get $ORDER))
  (func (export "ptr_w") (result i32) (global.get $W))
  (func (export "ptr_post") (result i32) (global.get $P))
  (func (export "ptr_cut") (result i32) (global.get $CUT))
  (func (export "ptr_asked") (result i32) (global.get $ASKED))
  (func (export "ptr_opts") (result i32) (global.get $OPTS))
  (func (export "opt_stride") (result i32) (global.get $STRIDE))
  (func (export "ptr_ans_prob") (result i32) (global.get $ANS_PROB))
  (func (export "ptr_ans_v") (result i32) (global.get $ANS_V))
  (func (export "ptr_ans_none") (result i32) (global.get $ANS_NONE))
  (func (export "n_max") (result i32) (global.get $N_MAX))
  (func (export "k_max") (result i32) (global.get $K_MAX))
  (func (export "g_max") (result i32) (global.get $G_MAX))
  (func (export "n_opts") (result i32) (global.get $nOpts))
  (func (export "n_groups") (result i32) (global.get $nGroups))
  (func (export "plan_kind") (result i32) (global.get $kind))
  (func (export "anchor_pos") (result i32) (global.get $anchor))
  (func (export "rounds") (result i32) (global.get $rounds))
  (func (export "median_side") (result f64) (global.get $medSide))
  (func (export "pad_px") (result i32) (global.get $pad))
  (func (export "z_read") (result f64) (global.get $zRead))
  (func (export "px_budget") (result f64) (global.get $pxBudget))
  (func (export "n_pieces") (result i32)
    (local $i i32) (local $c i32)
    (local.set $i (i32.const 1))
    (block $d (loop $l
      (br_if $d (i32.gt_s (local.get $i) (global.get $n)))
      (local.set $c (i32.add (local.get $c) (call $cut (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (local.get $c))
  (func (export "leader_pos") (result i32) (call $leader))
  (func (export "leader_blob") (result i32) (call $ord (call $leader)))
  (func (export "leader_p") (result f64) (f64.load (call $pp (call $leader))))
  (func (export "leader_v") (result f64) (call $vbar (call $leader)))
  (func (export "leader_single") (result i32) (call $single (call $leader)))
)
