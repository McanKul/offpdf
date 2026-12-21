//! A mixed layer on the second page must not affect the first page's own
//! save pipeline. Real PDF outputs, not just the planned operator lists.
use crate::pdf_engine::{
    edit_forms::{list_form_fields, FormValue},
    text_edit::{
        engines::RunOpts,
        poppler::render_page,
        testkit::producers::{DocBuilder, PageSpec, HELVETICA},
        tests_e2e::{E2e, SaveOpts},
    },
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn fixture(t: &E2e, form: bool) -> (PathBuf, Vec<Value>) {
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let page = d.reserve();
    let mut first = PageSpec::new(
        b"BT /F1 12 Tf 15 100 Td (Secret) Tj ET",
        &format!("/Font << /F1 {f} 0 R >>"),
    )
    .media(Some("[0 0 180 140]"));
    if form {
        let widget = d.add(format!(
            "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /F 4 /Rect [15 30 150 50] \
             /P {page} 0 R /DA (/F1 12 Tf 0 g) >>"
        ));
        d.catalog_extra.push_str(&format!(
            " /AcroForm << /Fields [{widget} 0 R] /DA (/F1 12 Tf 0 g) /DR << /Font << /F1 {f} 0 R >> >> >>"
        ));
        first = first.with(&format!("/Annots [{widget} 0 R]"));
    }
    d.page_at(page, first);
    d.page(
        PageSpec::new(
            b"q 1 0 0 rg 10 20 70 40 re f Q q 0 0 1 rg 50 20 70 40 re f Q",
            "",
        )
        .media(Some("[0 0 180 140]")),
    );
    let path = t.file("other-pipeline.pdf", &d.build());
    let (fp, page) = t.page(&path, 1);
    assert_eq!(page.artwork.len(), 2);
    let rect = |x, y, w, h, fill: &str| {
        json!({
            "kind":"rect","pageIndex":1,"rect":{"x":x,"y":y,"w":w,"h":h},
            "fill": fill, "stroke":"none"
        })
    };
    let layers = vec![
        rect(10, 10, 140, 60, "#00ffff"),
        rect(30, 20, 60, 40, "#ff00ff"),
        rect(90, 30, 10, 15, "#00ff00"),
        json!({"kind":"layerOrder","pageIndex":1,"sourcePageIndex":1,
            "sourceFingerprint":fp,"slots":[0,1,2]}),
    ];
    (path, layers)
}

fn check_layers(t: &E2e, pdf: &Path) {
    t.assert_checks_clean(pdf);
    let raster = render_page(&t.engines, pdf, 2, 72, t.scratch.dir(), &RunOpts::default()).unwrap();
    let at = |x: u32, y: u32| {
        let pos = ((raster.h - 1 - y) * raster.w + x) as usize * 3;
        &raster.rgb[pos..pos + 3]
    };
    assert_eq!(at(20, 15), [0, 255, 255]);
    assert_eq!(at(20, 40), [255, 0, 0]);
    assert_eq!(at(40, 40), [255, 0, 255]);
    assert_eq!(at(80, 40), [0, 0, 255]);
    assert_eq!(at(95, 40), [0, 255, 0]);
}

#[test]
fn layer_order_other_page_redaction_survives_but_same_page_is_refused() {
    let Some(t) = E2e::new("ordered_redaction") else {
        return;
    };
    let (path, mut layers) = fixture(&t, false);
    let redact = |page| {
        json!({
            "kind":"redact","pageIndex":page,"rect":{"x":5,"y":90,"w":150,"h":30},
            "fill":"#000000"
        })
    };
    layers.push(redact(1));
    let failure = t.save(&[(&path, "1-z")], layers.clone()).err().unwrap();
    assert_eq!(failure.code, "LAYER_ORDER_UNSUPPORTED");
    layers.pop();
    layers.push(redact(0));
    let saved = t
        .save(&[(&path, "1-z")], layers)
        .unwrap_or_else(|e| panic!("{e:?}"));
    check_layers(&t, &saved.path);
    assert!(!t.words(&saved.path, 0).contains("Secret"));
}

#[test]
fn layer_order_other_page_interactive_and_flattened_form_values_survive() {
    let Some(t) = E2e::new("ordered_forms") else {
        return;
    };
    let (path, layers) = fixture(&t, true);
    for flatten in [false, true] {
        let saved = t
            .save_with(
                &[(&path, "1-z")],
                layers.clone(),
                SaveOpts {
                    form_values: vec![FormValue {
                        name: "name".into(),
                        value: "Ada".into(),
                    }],
                    flatten_form: flatten,
                    ..Default::default()
                },
            )
            .unwrap_or_else(|e| panic!("flatten={flatten}: {e:?}"));
        check_layers(&t, &saved.path);
        if flatten {
            assert!(t.words(&saved.path, 0).contains("Ada"));
        } else {
            let fields = list_form_fields(saved.path.to_str().unwrap()).unwrap();
            assert!(fields
                .iter()
                .any(|f| f.name == "name" && f.value.as_deref() == Some("Ada")));
        }
    }
}
