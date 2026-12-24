export const STD_MODULE = "$std";

// Library code the compiler calls for string methods, slicing, and parsing.
// It is ordinary Indy, so it runs in Wasm; only functions a program uses are
// kept. `string_x` is the method `s.x(...)`; `strings_x` is `parts.x(...)`
// on a string[].
export const STD_SOURCE = `
extern fn __indy_str_index_of(s: string, part: string, from: i32) -> i32
extern fn __indy_str_last_index_of(s: string, part: string) -> i32
extern fn __indy_str_upper(s: string) -> string
extern fn __indy_str_lower(s: string) -> string
extern fn __indy_str_trim(s: string) -> string
extern fn __indy_str_trim_start(s: string) -> string
extern fn __indy_str_trim_end(s: string) -> string
extern fn __indy_str_replace(s: string, old: string, new: string) -> string
extern fn __indy_str_parse_f64(s: string) -> f64
extern fn __indy_fmt_fixed(x: f64, digits: i32) -> string

pub fn slice(s: string, start: i32, end: i32) -> string
  if start < 0 or end < start or end > s.len
    panic("string slice \\{start}..\\{end} is outside 0..\\{s.len}")
  __substring(s, start, end)

pub fn string_slice_from(s: string, start: i32) -> string
  slice(s, start, s.len)

# s.at(i): the character's number at i, or -1 past either end, for looking ahead.
pub fn string_at(s: string, i: i32) -> i32
  if u32(i) < u32(s.len) then s[i] else -1

pub fn string_find(s: string, part: string) -> i32
  __indy_str_index_of(s, part, 0)

pub fn string_find_from(s: string, part: string, start: i32) -> i32
  __indy_str_index_of(s, part, start)

pub fn string_find_last(s: string, part: string) -> i32
  __indy_str_last_index_of(s, part)

pub fn string_contains(s: string, part: string) -> bool
  __indy_str_index_of(s, part, 0) >= 0

# c in s, for the number of a character.
pub struct __Chars
  s: string

pub fn __chars_of(s: string) -> __Chars => __Chars(s)

pub fn __Chars.contains(self, c: i32) -> bool
  for i in 0..self.s.len
    if self.s[i] == c
      return true
  c > 0xFFFF and self.s.contains(chr(c))

pub fn string_starts_with(s: string, part: string) -> bool
  part.len <= s.len and __substring(s, 0, part.len) == part

pub fn string_ends_with(s: string, part: string) -> bool
  part.len <= s.len and __substring(s, s.len - part.len, s.len) == part

pub fn string_upper(s: string) -> string
  __indy_str_upper(s)

pub fn string_lower(s: string) -> string
  __indy_str_lower(s)

pub fn string_trim(s: string) -> string
  __indy_str_trim(s)

pub fn string_trim_start(s: string) -> string
  __indy_str_trim_start(s)

pub fn string_trim_end(s: string) -> string
  __indy_str_trim_end(s)

pub fn string_replace(s: string, old: string, new: string) -> string
  if old.len == 0
    panic("replace needs a non-empty string to look for")
  __indy_str_replace(s, old, new)

pub fn string_repeat(s: string, count: i32) -> string
  if count < 0
    panic("repeat count \\{count} is negative")
  mut out = ""
  mut part = s
  mut n = count
  while n > 0
    if (n & 1) == 1
      out += part
    n >>= 1
    if n > 0
      part += part
  out

# An empty separator splits into single characters (UTF-16 units).
pub fn string_split(s: string, sep: string) -> string[]
  if sep.len == 0
    # The characters: an emoji, two units, stays whole.
    mut pairs = 0
    for i in 0..s.len - 1
      if __code_point(s, i).1 == 2
        pairs += 1
    let chars = string[s.len - pairs]
    mut from = 0
    for i in 0..chars.len
      let end = from + __code_point(s, from).1
      chars[i] = __substring(s, from, end)
      from = end
    return chars
  mut count = 1
  mut at = __indy_str_index_of(s, sep, 0)
  while at >= 0
    count += 1
    at = __indy_str_index_of(s, sep, at + sep.len)
  let parts = string[count]
  mut start = 0
  for i in 0..count - 1
    let end = __indy_str_index_of(s, sep, start)
    parts[i] = __substring(s, start, end)
    start = end + sep.len
  parts[count - 1] = __substring(s, start, s.len)
  parts

pub fn string_lines(s: string) -> string[]
  if s.len == 0
    return string[0]
  let text = if string_ends_with(s, "\\n") then __substring(s, 0, s.len - 1) else s
  let parts = string_split(text, "\\n")
  for i in 0..parts.len
    let p = parts[i]
    if p.len > 0 and p[p.len - 1] == '\\r'
      parts[i] = __substring(p, 0, p.len - 1)
  parts

pub fn strings_join(parts: string[], sep: string) -> string
  if parts.len == 0
    return ""
  mut out = parts[0]
  for i in 1..parts.len
    out = out + sep + parts[i]
  out

# Whole numbers: optional spaces, an optional sign, then decimal digits
# (with _ allowed between them), or 0x / 0b / 0o digits.
fn parse_int(s: string, min: i64, max: i64, mut ok: bool) -> i64
  ok = false
  mut i = 0
  mut end = s.len
  while i < end and is_space(s[i])
    i += 1
  while end > i and is_space(s[end - 1])
    end -= 1
  mut negative = false
  if i < end and (s[i] == '-' or s[i] == '+')
    negative = s[i] == '-'
    i += 1
  mut base: u64 = 10
  if i + 1 < end and s[i] == '0'
    let mark = s[i + 1] | 32
    if mark == 'x'
      base = 16
    elif mark == 'b'
      base = 2
    elif mark == 'o'
      base = 8
    if base != 10
      i += 2
  if i >= end
    return 0
  # Accumulate the magnitude as u64 so the most negative value fits.
  let limit: u64 = if negative then u64(0) - u64(min) else u64(max)
  mut value: u64 = 0
  mut digits = 0
  mut last_underscore = false
  while i < end
    let c = s[i]
    i += 1
    if c == '_' and digits > 0 and not last_underscore
      last_underscore = true
      continue
    last_underscore = false
    let d = digit_value(c)
    if d < 0 or u64(d) >= base
      return 0
    if u64(d) > limit or value > (limit - u64(d)) / base
      return 0
    value = value * base + u64(d)
    digits += 1
  if last_underscore
    return 0
  ok = true
  if negative
    return i64(u64(0) - value)
  i64(value)

fn is_space(c: i32) -> bool
  c == ' ' or (c >= '\\t' and c <= '\\r')

fn digit_value(c: i32) -> i32
  if c >= '0' and c <= '9'
    return c - '0'
  let lower = c | 32
  if lower >= 'a' and lower <= 'z'
    return lower - 'a' + 10
  -1

fn number_error(s: string, what: string) -> string
  "\\"\\{s}\\" is not \\{what}"

pub fn parse_i32(s: string) -> i32
  mut ok = false
  let n = parse_int(s, -2147483648, 2147483647, mut ok)
  if not ok
    panic(number_error(s, "an i32"))
  i32(n)

pub fn parse_i32_or(s: string, fallback: i32) -> i32
  mut ok = false
  let n = parse_int(s, -2147483648, 2147483647, mut ok)
  if ok then i32(n) else fallback

pub fn parse_u32(s: string) -> u32
  mut ok = false
  let n = parse_int(s, 0, 4294967295, mut ok)
  if not ok
    panic(number_error(s, "a u32"))
  u32(n)

pub fn parse_u32_or(s: string, fallback: u32) -> u32
  mut ok = false
  let n = parse_int(s, 0, 4294967295, mut ok)
  if ok then u32(n) else fallback

pub fn parse_i64(s: string) -> i64
  mut ok = false
  let n = parse_int(s, -9223372036854775808, 9223372036854775807, mut ok)
  if not ok
    panic(number_error(s, "an i64"))
  n

pub fn parse_i64_or(s: string, fallback: i64) -> i64
  mut ok = false
  let n = parse_int(s, -9223372036854775808, 9223372036854775807, mut ok)
  if ok then n else fallback

pub fn parse_f64(s: string) -> f64
  let x = __indy_str_parse_f64(s)
  if x != x
    panic(number_error(s, "a number"))
  x

pub fn parse_f64_or(s: string, fallback: f64) -> f64
  let x = __indy_str_parse_f64(s)
  if x != x then fallback else x
# Option[T] is a value that might be missing; Result[T, E] is a value or
# the error that stopped it. Some, None, Ok, and Err can be written alone.

pub enum Option[T]
  Some(value: T)
  None

pub enum Result[T, E]
  Ok(value: T)
  Err(error: E)

pub fn Option[T].is_some(self) -> bool
  match self
    Some(_) => return true
    None => return false

pub fn Option[T].is_none(self) -> bool
  not self.is_some()

pub fn Option[T].unwrap(self) -> T
  match self
    Some(v) => return v
    None => panic("unwrap of None")

pub fn Option[T].unwrap_or(self, fallback: T) -> T
  match self
    Some(v) => return v
    None => return fallback

pub fn Option[T].unwrap_or_else(self, make: fn() -> T) -> T
  match self
    Some(v) => return v
    None => return make()

pub fn Option[T].expect(self, message: string) -> T
  match self
    Some(v) => return v
    None => panic(message)

pub fn Option[T].map[U](self, f: fn(T) -> U) -> Option[U]
  match self
    Some(v) => return Some(f(v))
    None => return None

pub fn Option[T].and_then[U](self, f: fn(T) -> Option[U]) -> Option[U]
  match self
    Some(v) => return f(v)
    None => return None

pub fn Option[T].filter(self, keep: fn(T) -> bool) -> Option[T]
  match self
    Some(v) => return if keep(v) then self else None
    None => return None

pub fn Option[T].or_else(self, make: fn() -> Option[T]) -> Option[T]
  match self
    Some(_) => return self
    None => return make()

pub fn Option[T].ok_or[E](self, error: E) -> Result[T, E]
  match self
    Some(v) => return Ok(v)
    None => return Err(error)

# Runs f and gives Ok with its result, or Err with the message if it panics.
global fn catch_panic[T](f: fn() -> T) -> Result[T, string]
  let run: fn() -> Result[T, string] = fn() => Ok(f())
  let failed: fn(string) -> Result[T, string] = fn(message) => Err(message)
  __try_call(run, failed)

pub fn Result[T, E].is_ok(self) -> bool
  match self
    Ok(_) => return true
    Err(_) => return false

pub fn Result[T, E].is_err(self) -> bool
  not self.is_ok()

pub fn Result[T, E].unwrap(self) -> T
  match self
    Ok(v) => return v
    Err(e) => panic("unwrap of Err(" + str(e) + ")")

pub fn Result[T, E].unwrap_or(self, fallback: T) -> T
  match self
    Ok(v) => return v
    Err(_) => return fallback

pub fn Result[T, E].unwrap_or_else(self, make: fn(E) -> T) -> T
  match self
    Ok(v) => return v
    Err(e) => return make(e)

pub fn Result[T, E].expect(self, message: string) -> T
  match self
    Ok(v) => return v
    Err(e) => panic(message + ": " + str(e))

pub fn Result[T, E].unwrap_err(self) -> E
  match self
    Ok(_) => panic("unwrap_err of Ok")
    Err(e) => return e

pub fn Result[T, E].map[U](self, f: fn(T) -> U) -> Result[U, E]
  match self
    Ok(v) => return Ok(f(v))
    Err(e) => return Err(e)

pub fn Result[T, E].map_err[F](self, f: fn(E) -> F) -> Result[T, F]
  match self
    Ok(v) => return Ok(v)
    Err(e) => return Err(f(e))

pub fn Result[T, E].and_then[U](self, f: fn(T) -> Result[U, E]) -> Result[U, E]
  match self
    Ok(v) => return f(v)
    Err(e) => return Err(e)

pub fn Result[T, E].ok(self) -> Option[T]
  match self
    Ok(v) => return Some(v)
    Err(_) => return None

pub fn string_parse_i32(s: string) -> Result[i32, string]
  mut ok = false
  let n = parse_int(s, -2147483648, 2147483647, mut ok)
  if ok then Ok(i32(n)) else Err(number_error(s, "an i32"))

pub fn string_parse_u32(s: string) -> Result[u32, string]
  mut ok = false
  let n = parse_int(s, 0, 4294967295, mut ok)
  if ok then Ok(u32(n)) else Err(number_error(s, "a u32"))

pub fn string_parse_i64(s: string) -> Result[i64, string]
  mut ok = false
  let n = parse_int(s, -9223372036854775808, 9223372036854775807, mut ok)
  if ok then Ok(n) else Err(number_error(s, "an i64"))

pub fn string_parse_f64(s: string) -> Result[f64, string]
  let x = __indy_str_parse_f64(s)
  if x != x then Err(number_error(s, "a number")) else Ok(x)

# Hashing, for hash(x) and Map.

pub fn hash_u32(x: u32) -> i32
  mut h = x
  h ^= h >> 16
  h *= 0x85eb_ca6b
  h ^= h >> 13
  h *= 0xc2b2_ae35
  h ^= h >> 16
  i32(h)

pub fn hash_u64(x: u64) -> i32
  mut h = x
  h ^= h >> 33
  h *= 0xff51_afd7_ed55_8ccd
  h ^= h >> 33
  h *= 0xc4ce_b9fe_1a85_ec53
  h ^= h >> 33
  i32(h)

# Equal numbers hash the same: adding 0.0 makes -0.0 into 0.0, and every NaN
# is one key.
pub fn hash_f64(x: f64) -> i32
  if x != x then 0 else hash_u64(u64((x + 0.0).to_bits()))

fn __same_f64(a: f64, b: f64) -> bool
  a == b or (a != a and b != b)

fn __same_f32(a: f32, b: f32) -> bool
  a == b or (a != a and b != b)

pub fn hash_string(s: string) -> i32
  mut h: u32 = 0x811c_9dc5
  for c in s
    h = (h ^ u32(c)) * 0x0100_0193
  hash_u32(h)

# A list that grows as values are added. xs[i] calls get, xs[i] = v calls set.

pub struct List[T]
  _items: T[] = []
  len: i32 = 0

# A slice index outside the slice: width is 1, or a vector's lane count.
fn __slice_index_failed(index: i32, length: i32, width: i32)
  if width == 1
    panic("slice index \\{index} is outside 0..\\{length}")
  panic("slice lanes \\{index}..\\{i64(index) + i64(width)} are outside 0..\\{length}")

# xs[a..b] past the ends of an array.
fn __array_slice_failed(start: i32, end: i32, length: i32)
  panic("array slice \\{start}..\\{end} is outside 0..\\{length}")

# A slice range outside the slice.
fn __slice_range_failed(start: i32, end: i32, length: i32)
  panic("slice range \\{start}..\\{end} is outside 0..\\{length}")

pub fn List[T].push(self, value: T)
  if self.len == self._items.len
    self._items = __resize(self._items, self.len * 2 + 4, value)
  self._items[self.len] = value
  self.len += 1

# xs.to_list() on an array: a List of a copy of its values.
pub fn List[T].__with_array(self, xs: T[]) -> List[T]
  if xs.len > 0
    self._items = __resize(xs, xs.len, xs[0])
    self.len = xs.len
  self

# [a, ..xs, b]: List[T]().__and(a).__and_all(xs).__and(b).
pub fn List[T].__and(self, value: T) -> List[T]
  self.push(value)
  self

pub fn List[T].__and_all(self, xs: List[T]) -> List[T]
  self.extend(xs)
  self

pub fn List[T].__and_array(self, xs: T[]) -> List[T]
  self._extend(xs, xs.len)
  self

pub fn List[T].__and_each[W](self, walk: W) -> List[T]
  for x in walk
    self.push(x)
  self

# A List around an array itself, not a copy: xs.map(f) on an array. Nothing
# keeps it, and the methods reached this way never change its length.
pub fn List[T].__over(self, xs: T[]) -> List[T]
  self._items = xs
  self.len = xs.len
  self

# What a sort did, into the array: a List's sort may end in another one.
pub fn List[T].__put_back(self, xs: T[])
  __move(xs, 0, self._items, 0, xs.len)

# xs.copy() on an array.
pub fn __copy_array[T](xs: T[]) -> T[] => xs[0..]

pub fn __sort_array[T](xs: T[])
  let list = List[T]().__over(xs)
  list.sort()
  list.__put_back(xs)

pub fn __sort_by_array[T](xs: T[], less: fn(T, T) -> bool)
  let list = List[T]().__over(xs)
  list.sort_by(less)
  list.__put_back(xs)

pub fn __sort_by_key_array[T, K](xs: T[], key: fn(T) -> K)
  let list = List[T]().__over(xs)
  list.sort_by_key(key)
  list.__put_back(xs)

pub fn List[T].pop(self) -> T
  if self.len == 0
    panic("pop from an empty list")
  self.len -= 1
  self._items[self.len]

pub fn List[T].try_pop(self) -> Option[T]
  if self.len == 0
    return None
  self.len -= 1
  Some(self._items[self.len])

pub fn List[T].get(self, i: i32) -> T
  if u32(i) >= u32(self.len)
    panic("list index \\{i} is outside 0..\\{self.len}")
  self._items[i]

# xs[i], or fallback where there is no i.
pub fn List[T].get_or(self, i: i32, fallback: T) -> T => if u32(i) < u32(self.len) then self._items[i] else fallback

pub fn List[T].set(self, i: i32, value: T)
  if u32(i) >= u32(self.len)
    panic("list index \\{i} is outside 0..\\{self.len}")
  self._items[i] = value

pub fn List[T].first(self) -> T
  if self.len == 0
    panic("first of an empty list")
  self._items[0]

pub fn List[T].last(self) -> T
  if self.len == 0
    panic("last of an empty list")
  self._items[self.len - 1]

pub fn List[T].clear(self)
  self.len = 0

# Keeps the first n values and drops the rest.
pub fn List[T].truncate(self, n: i32)
  if u32(n) > u32(self.len)
    panic("truncate to \\{n} is outside 0..=\\{self.len}")
  self.len = n

pub fn List[T].insert(self, i: i32, value: T)
  if u32(i) > u32(self.len)
    panic("insert at \\{i} is outside 0..=\\{self.len}")
  self.push(value)
  __move(self._items, i + 1, self._items, i, self.len - 1 - i)
  self._items[i] = value

pub fn List[T].remove(self, i: i32) -> T
  let value = self.get(i)
  self.len -= 1
  __move(self._items, i, self._items, i + 1, self.len - i)
  value

pub fn List[T].index_of(self, value: T) -> i32
  for i in 0..self.len
    if self._items[i] == value
      return i
  -1

pub fn List[T].contains(self, value: T) -> bool
  self.index_of(value) >= 0

# a == b: the same values in the same order, each compared with ==.
pub fn List[T].eq(self, other: List[T]) -> bool
  if self.len != other.len
    return false
  for i in 0..self.len
    if self._items[i] != other._items[i]
      return false
  true

pub fn List[T].reverse(self)
  mut a = 0
  mut b = self.len - 1
  while a < b
    let t = self._items[a]
    self._items[a] = self._items[b]
    self._items[b] = t
    a += 1
    b -= 1

pub fn List[T].to_array(self) -> T[]
  if self.len == 0
    return []
  __resize(self._items, self.len, self._items[0])

# A stable merge sort, by <.
pub fn List[T].sort(self)
  let n = self.len
  if n < 2
    return
  mut src = self._items
  mut dst = __resize(self._items, self._items.len, self._items[0])
  mut width = 1
  while width < n
    mut lo = 0
    while lo < n
      let mid = min(lo + width, n)
      let hi = min(lo + 2 * width, n)
      mut a = lo
      mut b = mid
      for k in lo..hi
        if a < mid and (b >= hi or not (src[b] < src[a]))
          dst[k] = src[a]
          a += 1
        else
          dst[k] = src[b]
          b += 1
      lo = hi
    let t = src
    src = dst
    dst = t
    width *= 2
  self._items = src

# Sorts by less(a, b): whether a goes before b. Equal values keep their order.
pub fn List[T].sort_by(self, less: fn(T, T) -> bool)
  let n = self.len
  if n < 2
    return
  mut src = self._items
  mut dst = __resize(self._items, self._items.len, self._items[0])
  mut width = 1
  while width < n
    mut lo = 0
    while lo < n
      let mid = min(lo + width, n)
      let hi = min(lo + 2 * width, n)
      mut a = lo
      mut b = mid
      for k in lo..hi
        if a < mid and (b >= hi or not less(src[b], src[a]))
          dst[k] = src[a]
          a += 1
        else
          dst[k] = src[b]
          b += 1
      lo = hi
    let t = src
    src = dst
    dst = t
    width *= 2
  self._items = src

pub fn List[T].each(self, f: fn(T))
  for i in 0..self.len
    f(self._items[i])

pub fn List[T].map[U](self, f: fn(T) -> U) -> List[U]
  let out = List[U]()
  for i in 0..self.len
    out.push(f(self._items[i]))
  out

pub fn List[T].filter(self, keep: fn(T) -> bool) -> List[T]
  let out = List[T]()
  for i in 0..self.len
    if keep(self._items[i])
      out.push(self._items[i])
  out

pub fn List[T].reduce[A](self, start: A, f: fn(A, T) -> A) -> A
  mut acc = start
  for i in 0..self.len
    acc = f(acc, self._items[i])
  acc

pub fn List[T].find_index(self, test: fn(T) -> bool) -> i32
  for i in 0..self.len
    if test(self._items[i])
      return i
  -1

pub fn List[T].find(self, test: fn(T) -> bool) -> Option[T]
  for i in 0..self.len
    if test(self._items[i])
      return Some(self._items[i])
  None

pub fn List[T].any(self, test: fn(T) -> bool) -> bool
  self.find_index(test) >= 0

pub fn List[T].all(self, test: fn(T) -> bool) -> bool
  for i in 0..self.len
    if not test(self._items[i])
      return false
  true

pub fn List[T].count(self, test: fn(T) -> bool) -> i32
  mut n = 0
  for i in 0..self.len
    if test(self._items[i])
      n += 1
  n

pub fn List[T].to_str(self) -> string
  mut text = "["
  for i in 0..self.len
    if i > 0
      text += ", "
    text += str(self._items[i])
  text + "]"

# A hash map that keeps keys in the order they were first set. Entries sit
# in arrays in that order; _slots is an open-addressing table (linear
# probing) of entry numbers + 1, with 0 for an empty slot. Where keys take
# time to compare (strings, structs, tuples), _hashes holds each entry's hash:
# keys are compared only where the hashes are equal, and a table that grows
# hashes nothing again.
# m[key] calls get, m[key] = v calls set.

pub struct Map[K, V]
  _keys: K[] = []
  _values: V[] = []
  _alive: bool[] = []
  _count: i32 = 0
  _slots: i32[] = []
  _hashes: i32[] = []
  len: i32 = 0

# What a type needs to be a Map key. A number, bool, string, or a struct,
# enum or tuple of those is a key as it is.
pub interface Key
  fn hash(self) -> i32
  fn eq(self, other: Self) -> bool

# The slot holding key, or the empty slot where it would go.
fn Map[K, V]._find(self, key: K) -> i32
  let mask = self._slots.len - 1
  let h = __hash(key)
  mut i = h & mask
  mut e = self._slots[i]
  if __keeps_hash(key)
    while e != 0 and not (self._hashes[e - 1] == h and __same(self._keys[e - 1], key))
      i = (i + 1) & mask
      e = self._slots[i]
    return i
  while e != 0 and not __same(self._keys[e - 1], key)
    i = (i + 1) & mask
    e = self._slots[i]
  i

# The entry number of key, or -1.
fn Map[K, V]._entry(self, key: K) -> i32
  if self._slots.len == 0
    return -1
  self._slots[self._find(key)] - 1

# The hash of entry e's key.
fn Map[K, V]._hash_of(self, e: i32) -> i32
  let key = self._keys[e]
  if __keeps_hash(key) then self._hashes[e] else __hash(key)

# Makes room for more entries, dropping removed ones.
fn Map[K, V]._rebuild(self, key: K, value: V)
  let room = max(8, (self.len + 1) * 2)
  let keys = __resize(self._keys, room, key)
  let values = __resize(self._values, room, value)
  let alive = bool[room]
  let hashes = i32[if __keeps_hash(key) then room else 0]
  mut n = 0
  for i in 0..self._count
    if self._alive[i]
      if __keeps_hash(key)
        hashes[n] = self._hashes[i]
      keys[n] = self._keys[i]
      values[n] = self._values[i]
      alive[n] = true
      n += 1
  self._keys = keys
  self._values = values
  self._alive = alive
  self._hashes = hashes
  self._count = n
  mut size = 8
  while size * 3 < room * 4
    size *= 2
  self._slots = i32[size]
  let mask = size - 1
  for e in 0..n
    # The keys all differ, so any empty slot will do.
    mut i = self._hash_of(e) & mask
    while self._slots[i] != 0
      i = (i + 1) & mask
    self._slots[i] = e + 1

pub fn Map[K, V].set(self, key: K, value: V)
  mut slot = 0
  if self._slots.len > 0
    slot = self._find(key)
    let e = self._slots[slot]
    if e != 0
      self._values[e - 1] = value
      return
  if self._count == self._keys.len
    self._rebuild(key, value)
    slot = self._find(key)
  if __keeps_hash(key)
    self._hashes[self._count] = __hash(key)
  self._keys[self._count] = key
  self._values[self._count] = value
  self._alive[self._count] = true
  self._count += 1
  self._slots[slot] = self._count
  self.len += 1

pub fn Map[K, V].find(self, key: K) -> Option[V]
  let e = self._entry(key)
  if e < 0 then None else Some(self._values[e])

pub fn Map[K, V].has(self, key: K) -> bool
  self._entry(key) >= 0

pub fn Map[K, V].get(self, key: K) -> V
  let e = self._entry(key)
  if e < 0
    panic("key \\{key} is not in the map; m.find(key) and m.get_or(key, fallback) allow for a missing key")
  self._values[e]

# a == b: the same keys, each with an equal value, in any order.
pub fn Map[K, V].eq(self, other: Map[K, V]) -> bool
  if self.len != other.len
    return false
  for i in 0..self._count
    if self._alive[i]
      let e = other._entry(self._keys[i])
      if e < 0
        return false
      if other._values[e] != self._values[i]
        return false
  true

pub fn Map[K, V].get_or(self, key: K, fallback: V) -> V
  let e = self._entry(key)
  if e < 0 then fallback else self._values[e]

# Takes key out; false if it was not there. The slots after it in the same
# run move back, so no slot is left marked as deleted.
pub fn Map[K, V].remove(self, key: K) -> bool
  if self._slots.len == 0
    return false
  mut i = self._find(key)
  let e = self._slots[i]
  if e == 0
    return false
  self._alive[e - 1] = false
  self.len -= 1
  let mask = self._slots.len - 1
  mut j = i
  while true
    j = (j + 1) & mask
    let f = self._slots[j]
    if f == 0
      break
    let home = self._hash_of(f - 1) & mask
    if ((j - home) & mask) >= ((j - i) & mask)
      self._slots[i] = f
      i = j
  self._slots[i] = 0
  true

pub fn Map[K, V].clear(self)
  self._slots = i32[self._slots.len]
  self._count = 0
  self.len = 0

pub fn Map[K, V].keys(self) -> List[K]
  let out = List[K]()
  for i in 0..self._count
    if self._alive[i]
      out.push(self._keys[i])
  out

pub fn Map[K, V].values(self) -> List[V]
  let out = List[V]()
  for i in 0..self._count
    if self._alive[i]
      out.push(self._values[i])
  out

# Pairs of each key and its value, in the order the keys were added.
pub fn Map[K, V].entries(self) -> List[(K, V)]
  let out = List[(K, V)]()
  for i in 0..self._count
    if self._alive[i]
      out.push((self._keys[i], self._values[i]))
  out

pub fn Map[K, V].to_str(self) -> string
  mut text = "{"
  mut first = true
  for i in 0..self._count
    if self._alive[i]
      if not first
        text += ", "
      first = false
      text += str(self._keys[i]) + ": " + str(self._values[i])
  text + "}"

# Ord: values that can be put in order. a.cmp(b) is negative when a goes
# first, 0 when they are equal, and positive when b goes first. A struct
# with cmp can use <, <=, > and >=, and be sorted.
pub interface Ord
  fn cmp(self, other: Self) -> i32

# Eq: values that can be compared with ==. A struct with eq uses it for ==.
pub interface Eq
  fn eq(self, other: Self) -> bool

pub fn i32_cmp(a: i32, b: i32) -> i32
  if a < b then -1 else if a > b then 1 else 0

pub fn i64_cmp(a: i64, b: i64) -> i32
  if a < b then -1 else if a > b then 1 else 0

pub fn u32_cmp(a: u32, b: u32) -> i32
  if a < b then -1 else if a > b then 1 else 0

pub fn u64_cmp(a: u64, b: u64) -> i32
  if a < b then -1 else if a > b then 1 else 0

pub fn f64_cmp(a: f64, b: f64) -> i32
  if a < b then -1 else if a > b then 1 else 0

pub fn string_cmp(a: string, b: string) -> i32
  if a < b then -1 else if a > b then 1 else 0

# a.eq(b), a.cmp(b) and a.hash() for the types that ==, < and hash take as
# they are: tuples, plain enums, and for eq structs, arrays and a T? too.
pub fn __equals[T](a, b: T) -> bool => a == b

pub fn __order[T](a, b: T) -> i32 => if a < b then -1 elif b < a then 1 else 0

# min, max and clamp of what is no number; a when they are equal.
pub fn __min_of[T](a, b: T) -> T => if b < a then b else a

pub fn __max_of[T](a, b: T) -> T => if a < b then b else a

pub fn __clamp_of[T](x, low, high: T) -> T => __min_of(__max_of(x, low), high)

# mod(a, b): a % b, and b more where the two are on different sides of zero.
pub fn __mod_i32(a, b: i32) -> i32
  let left = a % b
  if left != 0 and (left ^ b) < 0 then left + b else left

pub fn __mod_i64(a, b: i64) -> i64
  let left = a % b
  if left != 0 and (left ^ b) < 0 then left + b else left

pub fn __mod_f64(a, b: f64) -> f64
  let left = a % b
  if left != 0.0 and (left < 0.0) != (b < 0.0) then left + b else left + 0.0

pub fn __mod_f32(a, b: f32) -> f32
  let left = a % b
  if left != 0.0 and (left < 0.0) != (b < 0.0) then left + b else left + 0.0

pub fn __hash_of[T](a: T) -> i32 => hash(a)

pub fn i32_eq(a: i32, b: i32) -> bool
  a == b

pub fn i64_eq(a: i64, b: i64) -> bool
  a == b

pub fn u32_eq(a: u32, b: u32) -> bool
  a == b

pub fn u64_eq(a: u64, b: u64) -> bool
  a == b

pub fn f64_eq(a: f64, b: f64) -> bool
  a == b

pub fn bool_eq(a: bool, b: bool) -> bool
  a == b

pub fn string_eq(a: string, b: string) -> bool
  a == b

# A set of distinct values, kept in the order they were first added.
# The values are the keys of a Map, so they can be anything a Map key can.

pub struct Set[T]
  _m: Map[T, bool] = Map[T, bool]()
  len: i32 = 0

# true if value was new.
pub fn Set[T].add(self, value: T) -> bool
  if self._m.has(value)
    return false
  self._m.set(value, true)
  self.len += 1
  true

pub fn Set[T].has(self, value: T) -> bool
  self._m.has(value)

# a == b: the same values, in any order.
pub fn Set[T].eq(self, other: Set[T]) -> bool
  if self.len != other.len
    return false
  let m = self._m
  for i in 0..m._count
    if m._alive[i] and not other.has(m._keys[i])
      return false
  true

# true if value was there.
pub fn Set[T].remove(self, value: T) -> bool
  if not self._m.remove(value)
    return false
  self.len -= 1
  true

pub fn Set[T].clear(self)
  self._m.clear()
  self.len = 0

pub fn Set[T].values(self) -> List[T]
  self._m.keys()

pub fn Set[T].extend(self, other: Set[T])
  for v in other._m.keys()
    self.add(v)

pub fn Set[T].union(self, other: Set[T]) -> Set[T]
  let out = Set[T](Map[T, bool]())
  for v in self._m.keys()
    out.add(v)
  for v in other._m.keys()
    out.add(v)
  out

pub fn Set[T].intersect(self, other: Set[T]) -> Set[T]
  let out = Set[T](Map[T, bool]())
  for v in self._m.keys()
    if other.has(v)
      out.add(v)
  out

pub fn Set[T].difference(self, other: Set[T]) -> Set[T]
  let out = Set[T](Map[T, bool]())
  for v in self._m.keys()
    if not other.has(v)
      out.add(v)
  out

pub fn Set[T].to_str(self) -> string
  mut text = "{"
  mut first = true
  for v in self._m.keys()
    if not first
      text += ", "
    first = false
    text += str(v)
  text + "}"

# xs[a..b]: a new List of the values from a up to b.
pub fn List[T].slice(self, start: i32, end: i32) -> List[T]
  if start < 0 or end < start or end > self.len
    panic("list slice \\{start}..\\{end} is outside 0..\\{self.len}")
  List[T](self._items[start..end], end - start)

# A new List of the same values.
pub fn List[T].copy(self) -> List[T]
  self.slice(0, self.len)

pub fn Map[K, V].copy(self) -> Map[K, V]
  # Its arrays as they are, unless little of them is in use.
  if self.len > 0 and self.len * 4 >= self._keys.len
    return Map(self._keys[..], self._values[..], self._alive[..], self._count, self._slots[..], self._hashes[..], self.len)
  let out = Map[K, V]()
  for i in 0..self._count
    if self._alive[i]
      out.set(self._keys[i], self._values[i])
  out

# any, all and count look at each key and its value. There is no find with
# a test: find looks a key up.
pub fn Map[K, V].any(self, test: fn(K, V) -> bool) -> bool
  for i in 0..self._count
    if self._alive[i] and test(self._keys[i], self._values[i])
      return true
  false

pub fn Map[K, V].all(self, test: fn(K, V) -> bool) -> bool
  for i in 0..self._count
    if self._alive[i] and not test(self._keys[i], self._values[i])
      return false
  true

pub fn Map[K, V].count(self, test: fn(K, V) -> bool) -> i32
  mut n = 0
  for i in 0..self._count
    if self._alive[i] and test(self._keys[i], self._values[i])
      n += 1
  n

pub fn Set[T].any(self, test: fn(T) -> bool) -> bool
  for v in self
    if test(v)
      return true
  false

pub fn Set[T].all(self, test: fn(T) -> bool) -> bool
  for v in self
    if not test(v)
      return false
  true

pub fn Set[T].count(self, test: fn(T) -> bool) -> i32
  mut n = 0
  for v in self
    if test(v)
      n += 1
  n

pub fn Set[T].find(self, test: fn(T) -> bool) -> Option[T]
  for v in self
    if test(v)
      return Some(v)
  None

pub fn Set[T].copy(self) -> Set[T]
  Set[T](self._m.copy(), self.len)

pub fn List[T].slice_from(self, start: i32) -> List[T]
  self.slice(start, self.len)

pub fn List[T].to_set(self) -> Set[T]
  let out = Set[T](Map[T, bool]())
  for i in 0..self.len
    out.add(self._items[i])
  out

# More list helpers. sum, min and max need numbers (min and max anything
# with <); min_by_key and max_by_key give the first value with the
# smallest or largest key.

pub fn List[T].sum(self) -> T
  if self.len == 0
    return T[1][0]
  mut total = self._items[0]
  for i in 1..self.len
    total += self._items[i]
  total

pub fn List[T].min(self) -> T
  if self.len == 0
    panic("min of an empty list")
  mut best = self._items[0]
  for i in 1..self.len
    if self._items[i] < best
      best = self._items[i]
  best

pub fn List[T].max(self) -> T
  if self.len == 0
    panic("max of an empty list")
  mut best = self._items[0]
  for i in 1..self.len
    if best < self._items[i]
      best = self._items[i]
  best

pub fn List[T].min_by_key[K](self, key: fn(T) -> K) -> T
  if self.len == 0
    panic("min_by_key of an empty list")
  mut best = self._items[0]
  mut best_key = key(best)
  for i in 1..self.len
    let k = key(self._items[i])
    if k < best_key
      best = self._items[i]
      best_key = k
  best

pub fn List[T].max_by_key[K](self, key: fn(T) -> K) -> T
  if self.len == 0
    panic("max_by_key of an empty list")
  mut best = self._items[0]
  mut best_key = key(best)
  for i in 1..self.len
    let k = key(self._items[i])
    if best_key < k
      best = self._items[i]
      best_key = k
  best

# Sorts by key(x), smallest first. Each key is worked out once. Equal keys
# keep their order.
pub fn List[T].sort_by_key[K](self, key: fn(T) -> K)
  let n = self.len
  if n < 2
    return
  let keys = List[K]()
  let order = List[i32]()
  for i in 0..n
    keys.push(key(self._items[i]))
    order.push(i)
  order.sort_by(fn(a, b) => keys._items[a] < keys._items[b])
  let sorted = __resize(self._items, n, self._items[0])
  for i in 0..n
    sorted[i] = self._items[order._items[i]]
  self._items = sorted

# Sorted or turned around, as a new List.
pub fn List[T].sorted(self) -> List[T]
  let out = self.copy()
  out.sort()
  out

pub fn List[T].sorted_by(self, less: fn(T, T) -> bool) -> List[T]
  let out = self.copy()
  out.sort_by(less)
  out

pub fn List[T].sorted_by_key[K](self, key: fn(T) -> K) -> List[T]
  let out = self.copy()
  out.sort_by_key(key)
  out

pub fn List[T].reversed(self) -> List[T]
  let out = self.copy()
  out.reverse()
  out

pub fn List[T].extend(self, other: List[T])
  self._extend(other._items, other.len)

# The first n values of xs, which may be this list's own.
fn List[T]._extend(self, xs: T[], n: i32)
  if n == 0
    return
  if self.len + n > self._items.len
    self._items = __resize(self._items, max(self.len * 2 + 4, self.len + n), xs[0])
  __move(self._items, self.len, xs, 0, n)
  self.len += n

# xs + ys: a new List of the values of xs, then those of ys.
pub fn List[T].concat(self, other: List[T]) -> List[T]
  let out = List[T]()
  out.extend(self)
  out.extend(other)
  out

# A new List of the values of f(x) for each value, one after another.
# The values f gives, without the missing ones.
pub fn List[T].filter_map[U](self, f: fn(T) -> Option[U]) -> List[U]
  let out = List[U]()
  for i in 0..self.len
    match f(self._items[i])
      Some(x) => out.push(x)
      None => pass
  out

pub fn List[T].flat_map[U](self, f: fn(T) -> List[U]) -> List[U]
  let out = List[U]()
  for i in 0..self.len
    out.extend(f(self._items[i]))
  out

# Removes the values keep says no to.
pub fn List[T].retain(self, keep: fn(T) -> bool)
  mut kept = 0
  for i in 0..self.len
    let x = self._items[i]
    if keep(x)
      self._items[kept] = x
      kept += 1
  self.len = kept

# Removes each value equal to the one before it, so a sorted list keeps
# one of each.
pub fn List[T].dedup(self)
  if self.len < 2
    return
  mut kept = 1
  for i in 1..self.len
    if self._items[i] != self._items[kept - 1]
      self._items[kept] = self._items[i]
      kept += 1
  self.len = kept

# Makes every value this one.
pub fn List[T].fill(self, value: T)
  __fill(self._items, 0, value, self.len)

pub fn List[T].swap(self, i: i32, j: i32)
  let a = self.get(i)
  self._items[i] = self.get(j)
  self._items[j] = a

# The values n at a time; the last list has those left over.
pub fn List[T].chunks(self, n: i32) -> List[List[T]]
  if n < 1
    panic("chunks of \\{n} values")
  let out = List[List[T]]()
  mut at = 0
  while at < self.len
    out.push(self.slice(at, min(self.len - at, n) + at))
    at += min(n, self.len - at)
  out

# Each n values that stand side by side.
pub fn List[T].windows(self, n: i32) -> List[List[T]]
  if n < 1
    panic("windows of \\{n} values")
  let out = List[List[T]]()
  for i in 0..self.len - n + 1
    out.push(self.slice(i, i + n))
  out

# The values that pass test, and those that do not.
pub fn List[T].partition(self, test: fn(T) -> bool) -> (List[T], List[T])
  let yes = List[T]()
  let no = List[T]()
  for i in 0..self.len
    let x = self._items[i]
    if test(x)
      yes.push(x)
    else
      no.push(x)
  (yes, no)

# The first n values, or all of them if there are fewer.
pub fn List[T].take(self, n: i32) -> List[T]
  self.slice(0, max(0, min(n, self.len)))

# The values before the first that fails test, and those from it on.
pub fn List[T].take_while(self, test: fn(T) -> bool) -> List[T]
  mut n = 0
  while n < self.len and test(self._items[n])
    n += 1
  self.slice(0, n)

pub fn List[T].skip_while(self, test: fn(T) -> bool) -> List[T]
  mut n = 0
  while n < self.len and test(self._items[n])
    n += 1
  self.slice(n, self.len)

# All but the first n values.
pub fn List[T].skip(self, n: i32) -> List[T]
  self.slice(max(0, min(n, self.len)), self.len)

# A new List of the values n times over.
pub fn List[T].repeat(self, n: i32) -> List[T]
  if n < 0
    panic("repeat count \\{n} is negative")
  let out = List[T]()
  for k in 0..n
    out.extend(self)
  out

# In a list sorted with <: the index of value, or -1. With several equal
# values, any one of them.
pub fn List[T].binary_search(self, value: T) -> i32
  mut lo = 0
  mut hi = self.len
  while lo < hi
    let mid = lo + (hi - lo) / 2
    let v = self._items[mid]
    if v < value
      lo = mid + 1
    elif value < v
      hi = mid
    else
      return mid
  -1

# Each value as text, with sep between.
pub fn List[T].join(self, sep: string) -> string
  mut out = ""
  for i in 0..self.len
    if i > 0
      out += sep
    out += str(self._items[i])
  out

# Pairs of the values at the same index, as long as the shorter list.
pub fn List[T].zip[U](self, other: List[U]) -> List[(T, U)]
  let out = List[(T, U)]()
  let n = min(self.len, other.len)
  for i in 0..n
    out.push((self._items[i], other._items[i]))
  out

# Pairs of each index and its value.
pub fn List[T].enumerate(self) -> List[(i32, T)]
  let out = List[(i32, T)]()
  for i in 0..self.len
    out.push((i, self._items[i]))
  out

# A Map with the key and value f gives for each value, in order; a later
# value with the same key takes the place of an earlier one.
pub fn List[T].to_map[K, V](self, f: fn(T) -> (K, V)) -> Map[K, V]
  let out = Map[K, V]()
  for i in 0..self.len
    let (k, v) = f(self._items[i])
    out.set(k, v)
  out

# The values with the same key, in a List for each key, in the order the
# keys first come.
pub fn List[T].group_by[K](self, key: fn(T) -> K) -> Map[K, List[T]]
  let out = Map[K, List[T]]()
  for i in 0..self.len
    let item = self._items[i]
    let k = key(item)
    if let there = out.find(k)
      there.push(item)
    else
      out.set(k, [item])
  out

# m.get_or_add(k, value): the value there, or value, which is then there.
pub fn Map[K, V].get_or_add(self, key: K, value: V) -> V
  let e = self._entry(key)
  if e >= 0
    return self._values[e]
  self.set(key, value)
  value

# m.update(k, fallback, f): sets the value for k to f of the value there,
# or of fallback when k is not there, and gives the new value.
pub fn Map[K, V].update(self, key: K, fallback: V, f: fn(V) -> V) -> V
  let value = f(self.get_or(key, fallback))
  self.set(key, value)
  value

pub fn string_count(s: string, part: string) -> i32
  if part.len == 0
    panic("count needs a non-empty string to look for")
  mut n = 0
  mut at = __indy_str_index_of(s, part, 0)
  while at >= 0
    n += 1
    at = __indy_str_index_of(s, part, at + part.len)
  n

pub fn string_strip_prefix(s: string, part: string) -> string
  if string_starts_with(s, part) then __substring(s, part.len, s.len) else s

pub fn string_strip_suffix(s: string, part: string) -> string
  if string_ends_with(s, part) then __substring(s, 0, s.len - part.len) else s

fn __pad(s: string, width: i32, fill: string) -> string
  if fill.len == 0
    panic("padding needs a non-empty fill")
  let n = width - s.len
  __substring(string_repeat(fill, n / fill.len + 1), 0, n)

pub fn string_pad_start(s: string, width: i32, fill: string = " ") -> string
  if s.len >= width then s else __pad(s, width, fill) + s

pub fn string_pad_end(s: string, width: i32, fill: string = " ") -> string
  if s.len >= width then s else s + __pad(s, width, fill)

# Reversed by character: a pair of UTF-16 units that make one character
# stays in order.
pub fn string_reverse(s: string) -> string
  mut out = ""
  mut i = s.len
  while i > 0
    mut start = i - 1
    let c = s[start]
    if c >= 0xDC00 and c <= 0xDFFF and start > 0 and s[start - 1] >= 0xD800 and s[start - 1] <= 0xDBFF
      start -= 1
    out += __substring(s, start, i)
    i = start
  out

# The text before and after the first sep, or none when sep is not there.
pub fn string_split_once(s: string, sep: string) -> (string, string)?
  let at = s.find(sep)
  if at < 0
    return None
  (__substring(s, 0, at), __substring(s, at + sep.len, s.len))

# The character (code point) at i, and how many UTF-16 units it takes.
# A lone half of a pair is its own number.
fn __code_point(s: string, i: i32) -> (i32, i32)
  let c = s[i]
  if c >= 0xD800 and c <= 0xDBFF and i + 1 < s.len
    let d = s[i + 1]
    if d >= 0xDC00 and d <= 0xDFFF
      return (0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00), 2)
  (c, 1)

# The number of each character (code point).
pub fn string_chars(s: string) -> List[i32]
  let out = List[i32]()
  mut i = 0
  while i < s.len
    let (c, n) = __code_point(s, i)
    out.push(c)
    i += n
  out

# How many bytes the text takes as UTF-8.
pub fn string_utf8_len(s: string) -> i32
  mut total = 0
  mut i = 0
  while i < s.len
    let (c, n) = __code_point(s, i)
    total += if c < 0x80 then 1 elif c < 0x800 then 2 elif c < 0x10000 then 3 else 4
    i += n
  total

# The text as UTF-8 bytes. A lone half of a pair becomes U+FFFD.
pub fn string_utf8(s: string) -> List[i32]
  let out = List[i32]()
  mut i = 0
  while i < s.len
    mut (c, n) = __code_point(s, i)
    if c >= 0xD800 and c <= 0xDFFF
      c = 0xFFFD
    if c < 0x80
      out.push(c)
    elif c < 0x800
      out.push(0xC0 | (c >> 6))
      out.push(0x80 | (c & 0x3F))
    elif c < 0x10000
      out.push(0xE0 | (c >> 12))
      out.push(0x80 | ((c >> 6) & 0x3F))
      out.push(0x80 | (c & 0x3F))
    else
      out.push(0xF0 | (c >> 18))
      out.push(0x80 | ((c >> 12) & 0x3F))
      out.push(0x80 | ((c >> 6) & 0x3F))
      out.push(0x80 | (c & 0x3F))
    i += n
  out

pub fn f64_to_bits(x: f64) -> i64
  __f64_to_bits(x)

pub fn f32_to_bits(x: f32) -> i32
  __f32_to_bits(x)

# Bytes: a run of bytes that grows as bytes are added, for writing a binary
# format. Kept four to an i32 word; b[i] calls get and is 0..255.

pub struct Bytes
  _words: i32[] = []
  len: i32 = 0

pub fn Bytes.push(self, byte: i32)
  let n = self.len
  let w = n >> 2
  if w == self._words.len
    self._words = __resize(self._words, w * 2 + 4, 0)
  let shift = (n & 3) * 8
  self._words[w] = (self._words[w] & ~(0xFF << shift)) | ((byte & 0xFF) << shift)
  self.len = n + 1

pub fn Bytes.get(self, i: i32) -> i32
  if u32(i) >= u32(self.len)
    panic("bytes index \\{i} is outside 0..\\{self.len}")
  (self._words[i >> 2] >> ((i & 3) * 8)) & 0xFF

pub fn Bytes.set(self, i: i32, byte: i32)
  if u32(i) >= u32(self.len)
    panic("bytes index \\{i} is outside 0..\\{self.len}")
  let shift = (i & 3) * 8
  self._words[i >> 2] = (self._words[i >> 2] & ~(0xFF << shift)) | ((byte & 0xFF) << shift)

pub fn Bytes.clear(self)
  self.len = 0

# n as an unsigned LEB128 number: 7 bits a byte, the high bit set on all
# but the last. -1 is read as 0xFFFF_FFFF.
pub fn Bytes.push_uleb(self, n: i32)
  mut v = u32(n)
  while v >= 0x80
    self.push(i32(v & 0x7F) | 0x80)
    v = v >> 7
  self.push(i32(v))

# n as a signed LEB128 number, as Wasm writes i32.const.
pub fn Bytes.push_sleb(self, n: i32)
  mut v = n
  while true
    let byte = v & 0x7F
    v = v >> 7
    if (v == 0 and (byte & 0x40) == 0) or (v == -1 and (byte & 0x40) != 0)
      self.push(byte)
      return
    self.push(byte | 0x80)

pub fn Bytes.push_uleb64(self, n: i64)
  mut v = u64(n)
  while v >= 0x80
    self.push(i32(v & 0x7F) | 0x80)
    v = v >> 7
  self.push(i32(v))

pub fn Bytes.push_sleb64(self, n: i64)
  mut v = n
  while true
    let byte = i32(v & 0x7F)
    v = v >> 7
    if (v == 0 and (byte & 0x40) == 0) or (v == -1 and (byte & 0x40) != 0)
      self.push(byte)
      return
    self.push(byte | 0x80)

# Fixed-width numbers, least significant byte first.
pub fn Bytes.push_u16_le(self, n: i32)
  self.push(n)
  self.push(n >> 8)

pub fn Bytes.push_u32_le(self, n: i32)
  self.push(n)
  self.push(n >> 8)
  self.push(n >> 16)
  self.push(n >> 24)

pub fn Bytes.push_u64_le(self, n: i64)
  self.push_u32_le(i32(n))
  self.push_u32_le(i32(n >> 32))

pub fn Bytes.push_f32(self, x: f32)
  self.push_u32_le(x.to_bits())

pub fn Bytes.push_f64(self, x: f64)
  self.push_u64_le(x.to_bits())

# The UTF-8 bytes of s, without its length. A lone surrogate becomes U+FFFD.
pub fn Bytes.push_utf8(self, s: string)
  mut i = 0
  while i < s.len
    mut (c, n) = __code_point(s, i)
    if c < 0x80
      self.push(c)
    else
      if c >= 0xD800 and c <= 0xDFFF
        c = 0xFFFD
      if c < 0x800
        self.push(0xC0 | (c >> 6))
      elif c < 0x10000
        self.push(0xE0 | (c >> 12))
        self.push(0x80 | ((c >> 6) & 0x3F))
      else
        self.push(0xF0 | (c >> 18))
        self.push(0x80 | ((c >> 12) & 0x3F))
        self.push(0x80 | ((c >> 6) & 0x3F))
      self.push(0x80 | (c & 0x3F))
    i += n

pub fn Bytes.push_bytes(self, other: Bytes)
  if (self.len & 3) == 0
    # Whole words: the bytes line up.
    let words = (other.len + 3) >> 2
    let start = self.len >> 2
    if start + words > self._words.len
      self._words = __resize(self._words, (start + words) * 2 + 4, 0)
    __move(self._words, start, other._words, 0, words)
    self.len += other.len
    return
  for i in 0..other.len
    self.push(other.get(i))

pub fn Bytes.to_list(self) -> List[i32]
  let out = List[i32]()
  for i in 0..self.len
    out.push(self.get(i))
  out

# Copies the bytes into linear memory, for JavaScript to read there.
pub fn Bytes.copy_to(self, dest: slice_u8)
  if dest.len < self.len
    panic("copy_to needs \\{self.len} bytes, the slice has \\{dest.len}")
  for i in 0..self.len
    dest[i] = (self._words[i >> 2] >> ((i & 3) * 8)) & 0xFF

pub fn Bytes.eq(self, other: Bytes) -> bool
  if self.len != other.len
    return false
  for i in 0..self.len
    if self.get(i) != other.get(i)
      return false
  true

# Bytes(00 61 73 6d)
pub fn Bytes.to_str(self) -> string
  mut text = "Bytes("
  for i in 0..self.len
    if i > 0
      text = text + " "
    text = text + "\\{self.get(i):02x}"
  text + ")"

# Names: each distinct string gets a number, from 0 in the order first seen,
# so tables can key on an i32. intern_part takes a name out of a longer
# text, and makes a new string only the first time it sees that name.

pub struct Names
  _names: List[string] = List[string]()
  _hashes: List[i32] = List[i32]()
  _slots: i32[] = []
  len: i32 = 0

fn __hash_part(s: string, start: i32, end: i32) -> i32
  mut h: u32 = 0x811c_9dc5
  for i in start..end
    h = (h ^ u32(s[i])) * 0x0100_0193
  hash_u32(h)

fn __same_part(name: string, s: string, start: i32, end: i32) -> bool
  if name.len != end - start
    return false
  for i in 0..name.len
    if name[i] != s[start + i]
      return false
  true

# The slot for s[start..end]: the one holding its number + 1, or an empty one.
fn Names._slot(self, s: string, start: i32, end: i32, h: i32) -> i32
  let mask = self._slots.len - 1
  mut i = h & mask
  mut e = self._slots[i]
  while e != 0 and not (self._hashes[e - 1] == h and __same_part(self._names[e - 1], s, start, end))
    i = (i + 1) & mask
    e = self._slots[i]
  i

pub fn Names.intern(self, s: string) -> i32
  self.intern_part(s, 0, s.len)

pub fn Names.intern_part(self, s: string, start: i32, end: i32) -> i32
  if start < 0 or end < start or end > s.len
    panic("name \\{start}..\\{end} is outside 0..\\{s.len}")
  # Room for one more at most 3/4 full, so a search ends soon.
  if (self.len + 1) * 4 > self._slots.len * 3
    self._slots = i32[max(16, self._slots.len * 2)]
    let mask = self._slots.len - 1
    for id in 0..self.len
      mut i = self._hashes[id] & mask
      while self._slots[i] != 0
        i = (i + 1) & mask
      self._slots[i] = id + 1
  let h = __hash_part(s, start, end)
  let i = self._slot(s, start, end, h)
  let e = self._slots[i]
  if e != 0
    return e - 1
  let id = self.len
  self._names.push(if start == 0 and end == s.len then s else __substring(s, start, end))
  self._hashes.push(h)
  self._slots[i] = id + 1
  self.len = id + 1
  id

# The number of s, if it has one.
pub fn Names.find(self, s: string) -> i32?
  if self.len == 0
    return None
  let i = self._slot(s, 0, s.len, __hash_part(s, 0, s.len))
  let e = self._slots[i]
  if e == 0 then None else Some(e - 1)

# The name with number id: names[id].
pub fn Names.get(self, id: i32) -> string
  if u32(id) >= u32(self.len)
    panic("name number \\{id} is outside 0..\\{self.len}")
  self._names[id]

# Character classes, for the number of a character such as s[i] or 'a'.
# They cover ASCII: other letters and digits are not counted.

pub fn i32_is_digit(c: i32) -> bool
  c >= '0' and c <= '9'

pub fn i32_is_alpha(c: i32) -> bool
  (c >= 'a' and c <= 'z') or (c >= 'A' and c <= 'Z')

pub fn i32_is_alnum(c: i32) -> bool
  i32_is_digit(c) or i32_is_alpha(c)

pub fn i32_is_upper(c: i32) -> bool
  c >= 'A' and c <= 'Z'

pub fn i32_is_lower(c: i32) -> bool
  c >= 'a' and c <= 'z'

pub fn i32_is_space(c: i32) -> bool
  c == ' ' or (c >= 9 and c <= 13)

# n.pow(e): n multiplied by itself e times, wrapping as * does.
pub fn i32_pow(base: i32, exp: i32) -> i32
  if exp < 0
    panic("pow exponent \\{exp} is negative")
  mut result = 1
  mut b = base
  mut e = exp
  while e > 0
    if (e & 1) == 1
      result *= b
    e >>= 1
    b *= b
  result

pub fn i64_pow(base: i64, exp: i32) -> i64
  if exp < 0
    panic("pow exponent \\{exp} is negative")
  mut result: i64 = 1
  mut b = base
  mut e = exp
  while e > 0
    if (e & 1) == 1
      result *= b
    e >>= 1
    b *= b
  result

pub fn u32_pow(base: u32, exp: i32) -> u32
  u32(i32_pow(i32(base), exp))

pub fn u64_pow(base: u64, exp: i32) -> u64
  u64(i64_pow(i64(base), exp))

# A range as a value, (0..5) or 1..=n by 2: len numbers from start, step
# apart. for x in r walks it without making a list.
pub struct Range
  start: i32
  step: i32
  len: i32

# Color(n): the variant numbered n, checked.
fn __enum_check(n: i32, count: i32, name: string) -> i32
  if u32(n) >= u32(count)
    panic("\\{name}(\\{n}): \\{name} has variants 0..\\{count}")
  n

fn __range(start: i32, end: i32, step: i32, inclusive: bool) -> Range
  if step == 0
    panic("range step is 0")
  let distance = if step > 0 then i64(end) - i64(start) else i64(start) - i64(end)
  let size = if step > 0 then i64(step) else 0 - i64(step)
  mut n: i64 = 0
  if distance > 0 or (distance == 0 and inclusive)
    n = if inclusive then distance / size + 1 else (distance - 1) / size + 1
  if n > 2147483647
    panic("range \\{start}..\\{end} has more than 2147483647 numbers")
  Range(start, step, i32(n))

pub fn Range.get(self, i: i32) -> i32
  if u32(i) >= u32(self.len)
    panic("range index \\{i} is outside 0..\\{self.len}")
  self.start + i * self.step

pub fn Range.contains(self, x: i32) -> bool
  let d = i64(x) - i64(self.start)
  let s = i64(self.step)
  d % s == 0 and d / s >= 0 and d / s < i64(self.len)

pub fn Range.to_list(self) -> List[i32]
  let out = List[i32]()
  for x in self
    out.push(x)
  out

pub fn Range.each(self, f: fn(i32))
  for x in self
    f(x)

pub fn Range.map[U](self, f: fn(i32) -> U) -> List[U]
  let out = List[U]()
  for x in self
    out.push(f(x))
  out

pub fn Range.filter(self, keep: fn(i32) -> bool) -> List[i32]
  let out = List[i32]()
  for x in self
    if keep(x)
      out.push(x)
  out

pub fn Range.sum(self) -> i32
  mut total = 0
  for x in self
    total += x
  total

pub fn Range.any(self, test: fn(i32) -> bool) -> bool
  for x in self
    if test(x)
      return true
  false

pub fn Range.all(self, test: fn(i32) -> bool) -> bool
  for x in self
    if not test(x)
      return false
  true

pub fn Range.count(self, test: fn(i32) -> bool) -> i32
  mut n = 0
  for x in self
    if test(x)
      n += 1
  n

pub fn Range.reduce[A](self, start: A, f: fn(A, i32) -> A) -> A
  mut acc = start
  for x in self
    acc = f(acc, x)
  acc

pub fn Range.find(self, test: fn(i32) -> bool) -> Option[i32]
  for x in self
    if test(x)
      return Some(x)
  None

# The numbers before the first that fails test.
pub fn Range.take_while(self, test: fn(i32) -> bool) -> Range
  mut n = 0
  for x in self
    if not test(x)
      break
    n += 1
  Range(self.start, self.step, n)

# The same numbers, last first.
pub fn Range.rev(self) -> Range
  if self.len == 0
    return self
  Range(self.start + (self.len - 1) * self.step, 0 - self.step, self.len)

pub fn Range.eq(self, other: Range) -> bool
  self.len == other.len and (self.len == 0 or (self.start == other.start and (self.len == 1 or self.step == other.step)))

pub fn Range.to_str(self) -> string
  let end = i64(self.start) + i64(self.len) * i64(self.step)
  let by = if self.step == 1 then "" else " by \\{self.step}"
  "\\{self.start}..\\{end}\\{by}"

# Formatting for "\\{x:...}": fixed decimals, a base, and padding.

pub fn fmt_fixed(x: f64, digits: i32) -> string
  __indy_fmt_fixed(x, digits)

pub fn fmt_radix(n: u64, negative: bool, base: i32, upper: bool) -> string
  if n == 0
    return "0"
  let digits = if upper then "0123456789ABCDEF" else "0123456789abcdef"
  let b = u64(base)
  mut text = ""
  mut v = n
  while v > 0
    let d = i32(v % b)
    text = digits[d..d + 1] + text
    v = v / b
  if negative then "-" + text else text

# align: 1 left, 2 right, 3 centre. zero puts zeros after any sign.
pub fn fmt_pad(s: string, width: i32, align: i32, zero: bool) -> string
  if s.len >= width
    return s
  let n = width - s.len
  if zero
    if s.starts_with("-") or s.starts_with("+")
      return s[..1] + "0".repeat(n) + s[1..]
    return "0".repeat(n) + s
  if align == 1
    return s + " ".repeat(n)
  if align == 3
    let left = n / 2
    return " ".repeat(left) + s + " ".repeat(n - left)
  " ".repeat(n) + s
` + tupleHelpers(8);

/**
 * a == b, a < b and hash(a) on tuples: one function each per size, with
 * each value compared or hashed as a value of its own type would be.
 */
function tupleHelpers(most) {
  let text = "\n# Tuples: a == b, a < b (each value in turn) and hash(a).\n";
  for (let n = 2; n <= most; n++) {
    const names = "ABCDEFGH".slice(0, n).split("");
    const params = `[${names.join(", ")}]`;
    const type = `(${names.join(", ")})`;
    const at = (i) => [...Array(n).keys()].map(i);
    text += `\nfn __tuple_eq${n}${params}(a: ${type}, b: ${type}) -> bool\n  ${at((i) => `a.${i} == b.${i}`).join(" and ")}\n`;
    text += `\nfn __tuple_same${n}${params}(a: ${type}, b: ${type}) -> bool\n  ${at((i) => `__same(a.${i}, b.${i})`).join(" and ")}\n`;
    // The first values that differ decide, asked only with <.
    const order = (x, y) => {
      let e = `${x}.${n - 1} < ${y}.${n - 1}`;
      for (let i = n - 2; i >= 0; i--) e = `${x}.${i} < ${y}.${i} or (not (${y}.${i} < ${x}.${i}) and (${e}))`;
      return e;
    };
    text += `\nfn __tuple_lt${n}${params}(a: ${type}, b: ${type}) -> bool\n  ${order("a", "b")}\n`;
    text += `\nfn __tuple_gt${n}${params}(a: ${type}, b: ${type}) -> bool\n  ${order("b", "a")}\n`;
    text += `\nfn __tuple_hash${n}${params}(a: ${type}) -> i32\n  mut h = hash(a.0)\n`;
    for (const i of at((i) => i).slice(1)) text += `  h = hash_u32(u32(h) * 31 + u32(hash(a.${i})))\n`;
    text += "  h\n";
  }
  return text;
}
