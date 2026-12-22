# The seed

The Indy compiler is written in Indy, so building it takes an Indy compiler. This folder holds one:

- `indy.wasm`: the compiler, built for size from an earlier commit;
- `std.indy`: the standard library of that commit, since today's may use what that compiler does not know;
- `seed.json`: the commit, and the SHA-256 of both files.

The seed is only used to build. It compiles [`selfhost/`](../selfhost) once, that build compiles the same source again, and the second module is the compiler everything uses, made by today's code with today's library and optimizer ([`stages.js`](../src/compiler/stages.js)).

## Making a new one

`selfhost/` can only use what the seed knows. When it should use something newer, commit the compiler that knows it, then:

```bash
node scripts/seed.mjs update
```

That runs every test, builds the seed from the current commit, checks that it makes the same compiler, and writes these three files, to commit next. Each new seed adds about a quarter of a megabyte to the repository for good, so make one when it is needed, not with every change.

Changing or removing syntax takes the same two steps: teach the compiler the new form beside the old, update the seed, move `selfhost/` over, and only then drop the old form.

## Checking it

A binary cannot be reviewed, but it can be made again:

```bash
node scripts/seed.mjs verify --all
```

This builds the seed from the commit it names and compares the bytes, then does the same for the seed in that commit, and so on back to the first. That one was built by the JavaScript compiler Indy began with, whose last commit has the tag `js-compiler`.
