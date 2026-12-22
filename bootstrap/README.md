# The first Indy compiler, archived

This is the compiler Indy began with, written in JavaScript. It is frozen: no language feature, fix or optimization goes in here. The compiler that is developed is the one written in Indy, in [`selfhost/`](../selfhost).

It is kept for one job. A checkout has no built compiler in it, and the Indy compiler cannot compile itself before it exists, so `src/compiler/stages.js` has this one build it once. That build then compiles the same source again, and the second module is the one everything uses. So the module that is used was made by today's compiler, with today's library and optimizer.

What that asks of `selfhost/`: it must stay within the language this compiler knows, and mean the same in both. A feature added to Indy later cannot be used in the compiler's own source until this folder is replaced by something newer.
