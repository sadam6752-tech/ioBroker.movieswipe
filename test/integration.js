const path = require("node:path");
const assert = require("node:assert");
const { tests } = require("@iobroker/testing");

// Run integration tests for the adapter
tests.integration(path.join(__dirname, ".."), {
	defineAdditionalTests({ suite }) {
		suite("Both databases", getHarness => {
			let harness;
			const port = 39517;

			before(async function () {
				this.timeout(120000);
				harness = getHarness();
				await harness.changeAdapterConfig("movieswipe", {
					native: {
						port,
						bind: "127.0.0.1",
						dataSource: "tmdb",
						bothSources: true,
						tmdbApiKey: "test-key",
						tmdbLanguage: "de",
						autoSync: false,
					},
				});
				await harness.startAdapterAndWait(true);
			});

			after(async function () {
				this.timeout(60000);
				// js-controller 8 obeys sigKill only from its own host (see the skill notes)
				const stopped = harness.stopAdapter();
				const obj = await harness.objects.getObjectAsync("system.adapter.movieswipe.0");
				const host = obj && obj.common && obj.common.host;
				if (host && harness.isAdapterRunning()) {
					await harness.states.setStateAsync("system.adapter.movieswipe.0.sigKill", {
						val: -1,
						ack: false,
						from: `system.host.${host}`,
					});
				}
				await stopped;
			});

			it("serves both catalogs and the database of the asked source", async function () {
				this.timeout(120000);
				const base = `http://127.0.0.1:${port}`;
				let source = null;
				for (let i = 0; i < 60 && !source; i++) {
					try {
						source = await (await fetch(`${base}/api/source`)).json();
					} catch {
						await new Promise(resolve => setTimeout(resolve, 1000));
					}
				}
				assert.ok(source, "the web server did not answer");
				assert.strictEqual(source.source, "tmdb");
				assert.deepStrictEqual(
					source.catalogs.map(c => c.source),
					["tmdb", "poiskkino"],
				);
				// the PoiskKino database comes from the seed of the package
				const kp = await (await fetch(`${base}/data/movies-poiskkino.json?source=poiskkino&lang=de`)).json();
				assert.ok(kp.movies.length > 1000, `PoiskKino: ${kp.movies.length} titles`);
				assert.match(kp.movies[0].id, /^kp-/);
				// the TMDB database is empty until the first sync
				const tmdb = await (await fetch(`${base}/data/movies-poiskkino.json?lang=de`)).json();
				assert.strictEqual(tmdb.language, "de-DE");
				assert.deepStrictEqual(tmdb.movies, []);
			});
		});
	},
});
