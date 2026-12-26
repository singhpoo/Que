//! Rust Playwright adapter for the local decision fixtures. The Node runner
//! chooses every action from the returned AI snapshot. No page script or model.
use playwright_rs::{
    AriaRole, AriaSnapshotMode, AriaSnapshotOptions, BrowserContextOptions, LaunchOptions, Page,
    Playwright, Viewport,
};
use serde_json::{Value, json};
use std::io::{self, Write};
use tokio::io::{AsyncBufReadExt, BufReader};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .ok_or_else(|| format!("missing {key}").into())
}

async fn execute(page: &Page, request: &Value) -> Result<Value> {
    let mut inputs = 0;
    for step in request.as_array().ok_or("expected steps")? {
        match field(step, "op")? {
            "open" => {
                let url = field(step, "url")?;
                if !url.starts_with("data:text/html;charset=utf-8,") {
                    return Err("only offline fixtures".into());
                }
                page.goto(url, None).await?;
            }
            "click" => {
                let control = page.get_by_ref(field(step, "id")?);
                if let Some(panel) = step["slots"].as_str() {
                    // This fixture appends choices, preserving existing radios.
                    let slots = page.get_by_ref(panel).get_by_role(AriaRole::Radio, None);
                    let old = slots.count().await?;
                    control.click(None).await?;
                    slots.nth(old as i32).wait_for(None).await?;
                } else {
                    control.click(None).await?;
                }
                inputs += 1;
            }
            "fill" => {
                page.get_by_ref(field(step, "id")?)
                    .fill(field(step, "text")?, None)
                    .await?;
                inputs += 1;
            }
            "full" => {}
            _ => return Err("unknown action".into()),
        }
    }
    let text = page
        .aria_snapshot(AriaSnapshotOptions::default().mode(AriaSnapshotMode::Ai))
        .await?;
    Ok(json!({"inputs":inputs,"text":text}))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let shell = std::env::var("CHROMIUM_PATH")?;
    assert!(shell.ends_with("/isolated-shell.sh"));
    let pw = Playwright::launch().await?;
    let browser = pw
        .chromium()
        .launch_with_options(LaunchOptions::new().headless(true).executable_path(shell))
        .await?;
    let ctx = browser
        .new_context_with_options(
            BrowserContextOptions::builder()
                .viewport(Viewport {
                    width: 1280,
                    height: 720,
                })
                .offline(true)
                .accept_downloads(false)
                .build(),
        )
        .await?;
    let page = ctx.new_page().await?;
    page.set_default_timeout(3000.0).await;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    println!("ready");
    io::stdout().flush()?;
    while let Some(line) = lines.next_line().await? {
        let request: Value = serde_json::from_str(&line)?;
        let result = execute(&page, &request)
            .await
            .unwrap_or_else(|e| json!({"error":e.to_string()}));
        println!("{result}");
        io::stdout().flush()?;
    }
    browser.close().await?;
    Ok(())
}
