# Roadmap

What is not done yet. What is done is in [LANGUAGE.md](LANGUAGE.md), and in the Git history.

## Next

- **Say what is stable.** Write down which parts of the language, the modules and the JavaScript side others can build on, and make a first release.
- **More real programs.** The library grew from what examples and the compiler itself needed. New programs show what is missing better than a list does.
- **Firefox and Safari.** Run the playground's checks in both. `extern async fn` waits for them to support JavaScript Promise Integration.

## Larger ideas

- **Structs in linear memory.** A struct whose fields sit at fixed offsets, read through a typed address instead of offsets worked out by hand. It suits large tables, and data shared between threads, and leaves the garbage collector nothing to do.
- **Compiling on several threads.** Functions could be checked and lowered at the same time once the headers are known. This needs structs in linear memory first, since threads cannot share anything else.

## Looked at, and not worth it yet

- **Checking the library's headers once** instead of in each compile. It would save about 3% of the time, and a cache would have to repeat how a header makes copies of generic types.
- **An index of blocks and loops for the optimizer,** in place of the trees it builds. It would save 1 to 2%.
