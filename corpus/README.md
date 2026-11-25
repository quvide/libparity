# Corpora

Each corpus is a directory here holding one `inputs.ndjson.gz`: one JSON line per chart with the
notes the engines read (`id`, `hash`, `stepsType`, `notes`). `run.py --corpus NAME` (or
`LIBPARITY_CORPUS=NAME`) picks `corpus/NAME/`; the default is `public`. What is computed from a
corpus (the reference, port results, samples) goes to `.results/NAME/`, and `./run.py corpus list`
shows what exists.

`hash` is the GrooveStats chart hash (the one Simply Love, ITGmania and ArrowCloud use), so a
chart can be traced back to its simfile and matched across corpora built from different song
folders. `--sample N` takes the N lowest hashes, so samples of overlapping corpora overlap too.

| corpus    | where                                     | charts |
|-----------|-------------------------------------------|--------|
| `public`  | committed here: the StepMania 5 song pack | 15     |
| `private` | private git LFS repository, by invitation | 4,501  |
| your own  | built from your song folders              |        |

The public corpus is note data from the three songs bundled with StepMania 5.
StepMania's README places these songs under a Creative Commons non-commercial license. The corpus is not covered by this repository's licenses.

## Getting started

Start with the public corpus:

```shell
./run.py corpus reference   # the TS engine's output for the corpus
./run.py test               # fixtures and every port against it
```

Then build a corpus from your own charts and use it the same way:

```shell
./run.py --corpus local corpus extract ~/ITGmania/Songs
./run.py --corpus local corpus reference -j 6
./run.py --corpus local corpus sample      # quick check: 300 charts against the reference
./run.py --corpus local test
```

Generate the reference with the engine checked out before your change, then compare after it.
`corpus extract` reads every `.ssc` (or `.sm` when a folder has no `.ssc`) under the given
folders and keeps the dance-single charts (`--steps-type` for others). A chart found in several
packs is kept once, from the first folder in path order.

## The private corpus

The full corpus is kept in a private repository because it is note data from community packs.
With access:

```shell
git clone <private corpus repository> corpus/private
LIBPARITY_CORPUS=private ./run.py corpus reference -j 6
```

Changes to it are commits there; mention the corpus commit in libparity PRs whose corpus review
used it.
