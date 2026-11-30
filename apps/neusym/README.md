# neusym

The Neusym command-line interface under its short name. It runs [`@neusym/cli`](../cli/README.md) unchanged, so these work without cloning the repository:

```bash
npx neusym plan ./my-env
npx neusym lock ./my-env --write
npx neusym run ./my-env "<task>"
```

Inside a checkout the same `neusym` command is linked by `npm install`. See the [CLI README](../cli/README.md) for every command.
