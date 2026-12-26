//! A scripted Playwright Rust runner for the same local portal and independent
//! event ledger as frames.mjs. A job never retries a delivered input.
use playwright_rs::{
    AriaRole, BrowserContextOptions, GetByRoleOptions, LaunchOptions, Page, Playwright, Viewport,
};
use serde_json::{Value, json};
use std::io::{self, Write};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::task::JoinSet;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn name(label: &str) -> Option<GetByRoleOptions> {
    Some(GetByRoleOptions::default().name(label).exact(true))
}

async fn visit(page: &Page, job: &Value) -> Result<()> {
    let seed = job["seed"].as_u64().ok_or("no seed")?;
    let case = job["name"].as_str().ok_or("no case")?;
    let url = job["url"].as_str().ok_or("no url")?;
    let path = url
        .strip_prefix("http://127.0.0.1:")
        .ok_or("expected local server")?;
    let (port, rest) = path.split_once('/').ok_or("missing port")?;
    port.parse::<u16>()?;
    rest.strip_suffix("/shell")
        .ok_or("expected portal")?
        .parse::<u64>()?;
    let code = format!("RG{seed}");
    page.goto(url, None).await?;
    let resource = page
        .get_by_role(AriaRole::Heading, None)
        .first()
        .inner_text()
        .await?;
    if resource != format!("Resource group / {code}") {
        return Err("wrong resource".into());
    }
    if case == "late-blade" {
        page.get_by_role(AriaRole::Button, name("Configure"))
            .click(None)
            .await?;
    }
    if matches!(case, "replace-blade" | "reload-child") {
        page.frame_locator("iframe[name='editor'][src$='/draft']")
            .get_by_role(AriaRole::Button, name("Refresh"))
            .click(None)
            .await?;
    }
    // The pinned binding enumerates only the main frame in Page::frames.
    // Give it the nesting path and use its native FrameLocator auto-waits.
    let selector = "iframe[name='editor'][src$='/editor']";
    let editor = match case {
        "remote-nested" | "remote-wrapper" | "scaled-chain" => page
            .frame_locator("iframe[name='workspace']")
            .frame_locator(selector),
        "three-blades" => page
            .frame_locator("iframe[name='workspace']")
            .frame_locator("iframe[name='policy']")
            .frame_locator(selector),
        _ => page.frame_locator(selector),
    };
    editor
        .get_by_role(AriaRole::Textbox, name("Policy"))
        .fill(&code, None)
        .await
        .map_err(|e| format!("fill Policy: {e}"))?;
    if case.ends_with("-review") {
        editor
            .get_by_role(AriaRole::Button, name("Review"))
            .click(None)
            .await?;
        page.frame_locator("iframe[name='review'][src$='/review']")
            .get_by_role(AriaRole::Button, name("Approve"))
            .click(None)
            .await?;
    } else {
        editor
            .get_by_role(AriaRole::Button, name("Save"))
            .click(None)
            .await
            .map_err(|e| format!("click Save: {e}"))?;
    }
    let saved = format!("Saved {code}");
    let receipt = page.get_by_text(&saved, true);
    receipt
        .wait_for(None)
        .await
        .map_err(|e| format!("wait for receipt: {e}"))?;
    if receipt.inner_text().await? != saved {
        return Err("receipt mismatch".into());
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let slots: usize = std::env::args().nth(1).ok_or("missing workers")?.parse()?;
    assert!((1..=16).contains(&slots));
    let shell = std::env::var("CHROMIUM_PATH")?;
    assert!(shell.ends_with("/isolated-shell.sh"));
    let pw = Playwright::launch().await?;
    let browser = pw
        .chromium()
        .launch_with_options(LaunchOptions::new().headless(true).executable_path(shell))
        .await?;
    let mut setup = JoinSet::new();
    for _ in 0..slots {
        let browser = browser.clone();
        setup.spawn(async move {
            let ctx = browser
                .new_context_with_options(
                    BrowserContextOptions::builder()
                        .viewport(Viewport {
                            width: 1280,
                            height: 720,
                        })
                        .accept_downloads(false)
                        .build(),
                )
                .await?;
            let page = ctx.new_page().await?;
            page.set_default_timeout(2000.).await;
            playwright_rs::Result::Ok((ctx, page))
        });
    }
    let mut pages = Vec::new();
    while let Some(res) = setup.join_next().await {
        pages.push(res??);
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut jobs = JoinSet::new();
    while let Some(line) = lines.next_line().await? {
        let req: Value = serde_json::from_str(&line)?;
        let worker = req["worker"].as_u64().ok_or("missing worker")? as usize;
        let page = pages[worker].1.clone();
        jobs.spawn(async move {
            let result = if req["batch"] == "tabs" {
                Ok(())
            } else {
                visit(&page, &req["batch"]).await
            };
            let mut reply = json!({"worker":worker,"id":req["id"],"status":"DONE"});
            if let Err(err) = result {
                reply["status"] = json!("ERROR");
                reply["reason"] = json!(err.to_string());
            }
            println!("{reply}");
        });
    }
    while let Some(res) = jobs.join_next().await {
        res?;
    }
    io::stdout().flush()?;
    browser.close().await?;
    Ok(())
}
