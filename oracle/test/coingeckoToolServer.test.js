"use strict";

const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const proxyquire = require("proxyquire").noCallThru();

const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const { MARKET_DATA_TOOLS } = require("../src/elizaos/marketDataTools");

const ORACLE_ROOT = path.join(__dirname, "..");
const PACKAGE_NAME = "@coingecko/coingecko-mcp";
// Written out, not read from package.json: moving the version is then a deliberate edit here too,
// made by someone who has started the new release and looked at the tools it offers.
const PINNED_VERSION = "2.5.0";
const INSTALLED_PACKAGE = path.join(ORACLE_ROOT, "node_modules", ...PACKAGE_NAME.split("/"));

// What the tool catalogue may cost, in characters of tool descriptions. The framework's MCP plugin
// writes every offered tool's name and whole description into every prompt it composes, so this
// is paid on each model call a user's prompt makes.
//
// Measured with a real `tools/list` over stdio against 2.5.0, started with `--no-tools=docs` only:
// 49 tools, 131,108 characters of descriptions (132,871 as the plugin's `- **name**: description`
// lines). A fifth of that is 131,108 / 5 = 26,221.6; the budget is that, rounded down to 26,000.
// The nine tools kept today measure 20,683 (16% of the whole).
const CATALOGUE_BUDGET_CHARS = 26000;

function loadLaunchSettings() {
  // Loaded inside each test so a missing module fails that test, not the whole file.
  return require("../src/elizaos/coingeckoToolServer").coingeckoToolServer;
}

function loadOfferedTools() {
  return require("../src/elizaos/coingeckoToolServer").OFFERED_TOOLS;
}

function loadListCheck() {
  return require("../src/elizaos/coingeckoToolServer").checkOfferedTools;
}

// The package's own list of the tools it can offer, read from its files rather than from a started
// server: the server offers only what it is asked for, so it cannot say what else there is.
function packageTools() {
  const { endpoints } = require(path.join(INSTALLED_PACKAGE, "tools.js"));
  return new Map(endpoints.map(({ tool }) => [tool.name, tool]));
}

function descriptionChars(tools) {
  return tools.reduce((sum, tool) => sum + (tool.description || "").length, 0);
}

function loadCharacter() {
  // The character reads env files as it loads; a test must not depend on what is in them.
  return proxyquire("../src/elizaos/character.js", { dotenv: { config: () => ({}) } });
}

function isInsideInstalledPackage(file) {
  return fs.realpathSync(file).startsWith(fs.realpathSync(INSTALLED_PACKAGE) + path.sep);
}

async function listTools(settings) {
  const transport = new StdioClientTransport({
    command: settings.command,
    args: settings.args,
    // As the framework's MCP plugin starts it: the server's own settings and PATH. The MCP
    // library adds a few defaults of its own (HOME, USER, SHELL and the like).
    env: { ...settings.env, PATH: process.env.PATH },
    stderr: "pipe",
  });
  let serverErrors = "";
  transport.stderr.on("data", (chunk) => {
    serverErrors += chunk;
  });
  const client = new Client({ name: "oracle-test", version: "0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return tools;
  } catch (error) {
    // "Connection closed" alone says nothing; what the server printed says why.
    error.message = `${error.message}\n--- tool server stderr ---\n${serverErrors}`;
    throw error;
  } finally {
    await client.close();
  }
}

describe("the market-data tool server", function () {
  describe("launch settings", function () {
    it("starts with node's own executable, not through a shell or a package runner", function () {
      const settings = loadLaunchSettings()({});

      expect(settings.type).to.equal("stdio");
      expect(settings.command).to.equal(process.execPath);
    });

    it("runs the entry file of the installed package", function () {
      const [entry] = loadLaunchSettings()({}).args;

      expect(path.isAbsolute(entry)).to.equal(true);
      expect(isInsideInstalledPackage(entry)).to.equal(true);
    });

    // The entry is found through the package's main field. It has to be the file the package
    // itself names as its server, or a release that splits the two would start the wrong one.
    it("runs the file the package names as its server", function () {
      const [entry] = loadLaunchSettings()({}).args;
      const named = require(path.join(INSTALLED_PACKAGE, "package.json")).bin["mcp-server"];

      expect(fs.realpathSync(entry)).to.equal(
        fs.realpathSync(path.resolve(INSTALLED_PACKAGE, named)),
      );
    });

    // The documentation search off, then one include per tool kept. With any include the server
    // offers only the tools named, and a name it does not know stops it rather than being skipped.
    it("turns the documentation search off and names each tool it offers", function () {
      const [, ...options] = loadLaunchSettings()({}).args;

      expect(options).to.deep.equal([
        "--no-tools=docs",
        ...loadOfferedTools().map((name) => `--tool=${name}`),
      ]);
    });

    // `--tools=dynamic` replaces the named list with tools that call any endpoint. `--tools=code`
    // and `--tools=all` are ignored by 2.5.0 while tools are named, but would matter in another
    // release (the code tool sends the model's code and the key to a third party). Client presets
    // and capabilities rewrite the tools' schemas and names.
    it("passes nothing that turns on a kind of tool or rewrites the tools", function () {
      const [, ...options] = loadLaunchSettings()({}).args;
      const others = options.filter(
        (option) => option !== "--no-tools=docs" && !/^--tool=get_[a-z_]+$/.test(option),
      );

      expect(others).to.deep.equal([]);
    });

    it("uses the pro environment when a key is set", function () {
      const settings = loadLaunchSettings()({ COINGECKO_API_KEY: "a-key" });

      expect(settings.env).to.deep.equal({
        COINGECKO_PRO_API_KEY: "a-key",
        COINGECKO_ENVIRONMENT: "pro",
      });
    });

    // What the settings are with no key, not a claim that calls then succeed: the demo
    // environment wants a demo key, which the oracle does not have a setting for.
    it("names the demo environment and passes no key when none is set", function () {
      const settings = loadLaunchSettings()({});

      expect(settings.env).to.deep.equal({
        COINGECKO_PRO_API_KEY: "",
        COINGECKO_ENVIRONMENT: "demo",
      });
    });

    it("hands the server nothing from the oracle's environment but its own key", function () {
      const settings = loadLaunchSettings()({
        COINGECKO_API_KEY: "a-key",
        POSTGRES_PASSWORD: "not-for-the-server",
        SLACK_BOT_TOKEN: "not-for-the-server",
      });

      expect(Object.keys(settings.env).sort()).to.deep.equal([
        "COINGECKO_ENVIRONMENT",
        "COINGECKO_PRO_API_KEY",
      ]);
    });
  });

  describe("the tools offered", function () {
    it("are a non-empty list with no name twice", function () {
      const offered = loadOfferedTools();

      expect(offered).to.be.an("array").that.is.not.empty;
      expect(new Set(offered).size).to.equal(offered.length);
    });

    // A release that renames or drops one fails here, rather than the server refusing to list
    // any tool on a run day.
    it("are each a tool the installed package has", function () {
      const known = packageTools();

      expect(loadOfferedTools().filter((name) => !known.has(name))).to.deep.equal([]);
    });

    // Users paste a token's contract address, and ask for the top coins of a category, whose id
    // `get_coins_markets` takes from this list.
    it("include a lookup by contract address and the list of categories", function () {
      expect(loadOfferedTools()).to.include.members([
        "get_coins_contract",
        "get_list_coins_categories",
      ]);
    });

    // With no tool named the server offers every tool, so the list is checked when the module
    // loads and the oracle stops at start-up rather than run with the whole catalogue.
    describe("the check made when the module loads", function () {
      it("accepts the list kept", function () {
        expect(() => loadListCheck()(loadOfferedTools())).to.not.throw();
      });

      for (const [what, list] of [
        ["an empty list", []],
        ["an empty name", ["get_simple_price", ""]],
        ["a blank name", ["get_simple_price", "   "]],
        ["a name that is not text", ["get_simple_price", 42]],
        ["a name with space around it", [" get_simple_price"]],
        ["a name of underscores only", ["get__"]],
        ["a name twice", ["get_simple_price", "get_global", "get_simple_price"]],
        ["a list that is not an array", "get_simple_price"],
      ]) {
        it(`refuses ${what}`, function () {
          expect(() => loadListCheck()(list)).to.throw(/CoinGecko tool list/);
        });
      }
    });

    it("include every tool the watch expects of the server", function () {
      expect(loadOfferedTools()).to.include.members([...MARKET_DATA_TOOLS.coingecko_mcp_local]);
    });

    it("are described in fewer characters than the budget", function () {
      const known = packageTools();
      const offered = loadOfferedTools();
      const found = offered.map((name) => known.get(name)).filter(Boolean);

      // An unknown name is reported here as a failed assertion, not a TypeError.
      expect(found.length, "tools the package has").to.equal(offered.length);
      expect(descriptionChars(found)).to.be.below(CATALOGUE_BUDGET_CHARS);
    });
  });

  describe("the agent's character", function () {
    it("starts the server with exactly those launch settings", function () {
      const servers = loadCharacter().settings.mcp.servers;

      expect(servers.coingecko_mcp_local).to.deep.equal(loadLaunchSettings()(process.env));
    });

    it("starts every tool server it has from an installed package, with node itself", function () {
      const servers = Object.entries(loadCharacter().settings.mcp.servers);
      const nodeModules = fs.realpathSync(path.join(ORACLE_ROOT, "node_modules")) + path.sep;

      expect(servers).to.not.be.empty;
      for (const [name, server] of servers) {
        expect(server.type, name).to.equal("stdio");
        expect(server.command, name).to.equal(process.execPath);
        expect(fs.realpathSync(server.args[0]).startsWith(nodeModules), name).to.equal(true);
      }
    });
  });

  describe("the dependency", function () {
    it("is declared at the pinned version, with no range, and installed at it", function () {
      const declared = require("../package.json").dependencies[PACKAGE_NAME];
      const installed = require(path.join(INSTALLED_PACKAGE, "package.json")).version;

      expect(declared).to.equal(PINNED_VERSION);
      expect(installed).to.equal(PINNED_VERSION);
    });

    it("is locked at that version", function () {
      const lock = fs.readFileSync(path.join(ORACLE_ROOT, "bun.lock"), "utf8");

      expect(lock).to.include(`"${PACKAGE_NAME}@${PINNED_VERSION}"`);
    });
  });

  describe("started from the installed package", function () {
    this.timeout(30000);

    let tools;
    let names;
    before(async function () {
      tools = await listTools(loadLaunchSettings()({}));
      names = tools.map((tool) => tool.name);
    });

    it("offers exactly the tools named, and no other", function () {
      expect([...names].sort()).to.deep.equal([...loadOfferedTools()].sort());
    });

    // What the prompts are given, measured on the running server rather than the package's files.
    it("offers a catalogue described in fewer characters than the budget", function () {
      expect(descriptionChars(tools)).to.be.below(CATALOGUE_BUDGET_CHARS);
    });

    it("offers the fixed market-data tools", function () {
      expect(names).to.include.members(["get_simple_price", "get_coins_markets"]);
    });

    // The watch alerts when a server does not offer these. This is the same check made here, on
    // the installed package, so a move of the pin that drops one fails a test and not a run day.
    it("offers every tool the watch expects of it", function () {
      expect(names).to.include.members([...MARKET_DATA_TOOLS.coingecko_mcp_local]);
    });

    // The package has one, off unless asked for. It would send code written by the model, and the
    // CoinGecko key with it, to a third party to be run.
    it("offers no tool that runs code", function () {
      expect(names).to.not.include("execute");
    });

    // It would send text chosen by the model, which can carry a user's prompt, to a third party.
    it("offers no documentation search", function () {
      expect(names).to.not.include("search_docs");
    });

    it("offers endpoint tools only", function () {
      const others = names.filter((name) => !name.startsWith("get_"));

      expect(others).to.deep.equal([]);
    });
  });
});
