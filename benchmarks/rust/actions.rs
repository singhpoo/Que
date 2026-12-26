//! Local benchmark actions for existing public solvers. Every page, locator,
//! wait, read and input is owned by playwright-rs. There is no JS evaluator.
use playwright_rs::{
    AriaRole, BrowserContextOptions, ClickOptions, FilterOptions, FrameLocator, GetByRoleOptions,
    GotoOptions, LaunchOptions, Locator, Page, Playwright, SelectOption, Viewport, WaitForOptions,
    WaitForState, protocol::MouseButton,
};
use serde_json::{Value as V, json};
use std::io::{self, Write};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn string(v: &V) -> Result<&str> {
    v.as_str().ok_or_else(|| "expected string".into())
}
fn role(name: &str) -> Result<AriaRole> {
    Ok(match name {
        "button" => AriaRole::Button,
        "checkbox" => AriaRole::Checkbox,
        "radio" => AriaRole::Radio,
        "row" => AriaRole::Row,
        "cell" => AriaRole::Cell,
        "textbox" => AriaRole::Textbox,
        "tab" => AriaRole::Tab,
        "dialog" => AriaRole::Dialog,
        "heading" => AriaRole::Heading,
        _ => return Err(format!("unsupported role {name}").into()),
    })
}

fn locate(page: &Page, path: &V) -> Result<Locator> {
    let mut frame: Option<FrameLocator> = None;
    let mut target: Option<Locator> = None;
    for step in path.as_array().ok_or("expected locator path")? {
        let arg = &step[1];
        let parent = target.take();
        target = Some(match string(&step[0])? {
            "frame" if parent.is_none() => {
                let selector = string(arg)?;
                frame = Some(match frame {
                    Some(f) => f.frame_locator(selector),
                    None => page.frame_locator(selector),
                });
                continue;
            }
            "selector" => {
                let selector = string(arg)?;
                match (parent, frame.as_ref()) {
                    (Some(l), _) => l.locator(selector),
                    (_, Some(f)) => f.locator(selector),
                    _ => page.locator(selector),
                }
            }
            "role" => {
                let r = role(string(arg)?)?;
                let opt = step[2]["name"].as_str().map(|n| {
                    GetByRoleOptions::default()
                        .name(n)
                        .exact(step[2]["exact"] == true)
                });
                match (parent, frame.as_ref()) {
                    (Some(l), _) => l.get_by_role(r, opt),
                    (_, Some(f)) => f.get_by_role(r, opt),
                    _ => page.get_by_role(r, opt),
                }
            }
            "text" => {
                let text = string(arg)?;
                let exact = step[2]["exact"] == true;
                match (parent, frame.as_ref()) {
                    (Some(l), _) => l.get_by_text(text, exact),
                    (_, Some(f)) => f.get_by_text(text, exact),
                    _ => page.get_by_text(text, exact),
                }
            }
            "title" if parent.is_none() && frame.is_none() => {
                page.get_by_title(string(arg)?, false)
            }
            "nth" => parent
                .ok_or("nth without parent")?
                .nth(arg.as_i64().ok_or("bad index")?.try_into()?),
            "and" => parent
                .ok_or("and without parent")?
                .and_(&locate(page, arg)?),
            "has" => parent
                .ok_or("has without parent")?
                .filter(FilterOptions::default().has(locate(page, arg)?)),
            "contains" => parent
                .ok_or("contains without parent")?
                .filter(FilterOptions::default().has_text(string(arg)?)),
            _ => return Err("unsupported locator".into()),
        });
        frame = None;
    }
    target.ok_or_else(|| "empty locator".into())
}

async fn execute(page: &Page, p: &V) -> Result<V> {
    let op = string(&p["op"])?;
    let args = &p["args"];
    let first = &args[0];
    match op {
        "goto" => {
            let url = string(first)?;
            let tail = url
                .strip_prefix("http://127.0.0.1:")
                .ok_or("only loopback fixtures")?;
            let port = tail
                .split_once('/')
                .ok_or("missing path")?
                .0
                .parse::<u16>()?;
            if port == 0 {
                return Err("invalid port".into());
            }
            let timeout = args[1]["timeout"].as_u64().unwrap_or(5000);
            page.goto(
                url,
                Some(GotoOptions::new().timeout(Duration::from_millis(timeout))),
            )
            .await?;
        }
        "press" => page.keyboard().press(string(first)?, None).await?,
        "waitForMotion" => {
            // Separate sensitivity run on the finite-animation fixture only.
            // No access to its reward or internal readiness variable.
            page.wait_for_function(
                "() => !document.getAnimations().some(a=>a.pending || a.playState==='running')",
                None,
            )
            .await?;
        }
        "move" | "wheel" => {
            let x = first.as_f64().ok_or("bad x")?;
            let y = args[1].as_f64().ok_or("bad y")?;
            if op == "move" {
                page.mouse().move_to(x, y, None).await?
            } else {
                page.mouse().wheel(x, y).await?
            }
        }
        _ => {
            let l = locate(page, &p["path"])?;
            match op {
                "click" => {
                    let opts = (first["button"] == "right")
                        .then(|| ClickOptions::builder().button(MouseButton::Right).build());
                    l.click(opts).await?;
                }
                "fill" => l.fill(string(first)?, None).await?,
                "focus" => l.focus().await?,
                "check" => l.check(None).await?,
                "selectOption" => {
                    l.select_option(
                        SelectOption::Label(string(&first["label"])?.to_string()),
                        None,
                    )
                    .await?;
                }
                "waitFor" => {
                    let mut opts = WaitForOptions::builder();
                    if first["state"] == "hidden" {
                        opts = opts.state(WaitForState::Hidden);
                    }
                    if let Some(t) = first["timeout"].as_f64() {
                        opts = opts.timeout(t);
                    }
                    l.wait_for(Some(opts.build())).await?;
                }
                "isVisible" => return Ok(json!(l.is_visible().await?)),
                "innerText" => return Ok(json!(l.inner_text().await?)),
                "ariaSnapshot" => return Ok(json!(l.aria_snapshot(None).await?)),
                _ => return Err("unsupported action".into()),
            }
        }
    }
    Ok(V::Null)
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
                .accept_downloads(false)
                .build(),
        )
        .await?;
    let page = ctx.new_page().await?;
    page.set_default_timeout(1600.).await;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    println!("ready");
    io::stdout().flush()?;
    while let Some(line) = lines.next_line().await? {
        let request: V = serde_json::from_str(&line)?;
        let reply = match execute(&page, &request).await {
            Ok(result) => json!({"id":request["id"],"result":result}),
            Err(e) => json!({"id":request["id"],"error":format!("{}: {e}",request["op"])}),
        };
        println!("{reply}");
        io::stdout().flush()?;
    }
    browser.close().await?;
    Ok(())
}
