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

pub fn slice(s: string, start: i32, end: i32) -> string
  if start < 0 or end < start or end > s.len
    panic("string slice \\{start}..\\{end} is outside 0..\\{s.len}")
  __substring(s, start, end)

pub fn string_find(s: string, part: string) -> i32
  __indy_str_index_of(s, part, 0)

pub fn string_find_from(s: string, part: string, start: i32) -> i32
  __indy_str_index_of(s, part, start)

pub fn string_find_last(s: string, part: string) -> i32
  __indy_str_last_index_of(s, part)

pub fn string_contains(s: string, part: string) -> bool
  __indy_str_index_of(s, part, 0) >= 0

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
    let chars = string[s.len]
    for i in 0..s.len
      chars[i] = __substring(s, i, i + 1)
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
`;
