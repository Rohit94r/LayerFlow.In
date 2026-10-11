export default function PublicBand() {
  return (
    <section className="v2s public-band">
      <div className="wrap-narrow">
        <span
          className="kicker rv"
          style={{ color: "#fdba74", borderColor: "rgba(253,186,116,0.3)" }}
        >
          Engineered in the open
        </span>
        <h2 className="rv rv-d1">
          No lock-in.
          <br />
          No token markups.{" "}
          <span className="serif" style={{ color: "#fdba74" }}>
            No BS.
          </span>
        </h2>
        <p className="lede rv rv-d2">
          LayerFlow was created by developers who got tired of AI context rot, midnight rate limits,
          and paying twice for the same prompt history. Bring your own API keys, run locally, and
          control every single penny.
        </p>

        {/* Every number below is enforced by code, not measured by a stopwatch.
            "< 0.8s" and "0 lost chats" were removed: nothing in our tooling
            measured either, and check:prod only curls health endpoints. */}
        <div className="stat-row">
          <div className="stat rv">
            <div className="n" style={{ color: "#fff" }}>
              100% <em>BYOK</em>
            </div>
            <div className="l">your keys, your providers, your data</div>
          </div>
          <div className="stat rv rv-d1">
            <div className="n" style={{ color: "#fdba74" }}>
              $0.00 <em>markup</em>
            </div>
            <div className="l">direct provider billing — we never resell tokens</div>
          </div>
          <div className="stat rv rv-d2">
            <div className="n" style={{ color: "#fff" }}>
              402 <em>at cap</em>
            </div>
            <div className="l">requests hard-blocked, never silently over budget</div>
          </div>
        </div>

        <div className="public-links rv">
          <a
            href="/docs"
            target="_blank"
            rel="noopener noreferrer"
          >
            Read the documentation &amp; CLI setup →
          </a>
          <a
            href="/agents"
            target="_blank"
            rel="noopener noreferrer"
          >
            Explore agent templates &amp; workflows →
          </a>
          <a
            href="/pricing"
            target="_blank"
            rel="noopener noreferrer"
          >
            View pricing &amp; hard budget limits →
          </a>
        </div>
      </div>
    </section>
  );
}
