# Gezellig local preview

From the repository root, use Node.js 22.13 or newer and run

```sh
npm ci
npm run preview:build
```

Open `site/dist/index.html` directly in a browser. For an HTTP preview, run

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site/dist
```

Then open `http://127.0.0.1:8000/`. The build copies the local page assets and renders `README.md`, `USAGE.md` and `CONTRIBUTING.md` as offline HTML guides. Generated files stay in `site/dist/` and can be rebuilt at any time. The page uses relative paths and can also be opened under a repository prefix.
