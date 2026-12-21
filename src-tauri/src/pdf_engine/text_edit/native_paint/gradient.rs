//! A shading has no path of its own: its drawable area is the current clip.
//! Admit only a private rectangular clip and move its whole program, including
//! the coordinate system in which a local soft mask was installed.
use super::{Bounds, Matrix, PageModel, SnapshotContext};
use crate::pdf_engine::text_edit::{
    context::{get, resolve, Lookup, Res},
    fonts::number_of,
    geometry::{contains, mul, IDENTITY},
    lexer::{Op, Operator as O},
    state::ClipState,
    walker::{PaintKind, PaintRecord},
};
use lopdf::{Dictionary, Document, Object};
use std::collections::HashMap;

pub(in crate::pdf_engine::text_edit) struct Program<'a> {
    pub len: usize,
    pub shade: &'a Op,
    pub mask: Option<&'a [u8]>,
}

/// Exact, bounded language shared by inspection and the output slot verifier.
/// A gs is allowed only here, never as an arbitrary piece of vector setup.
pub(in crate::pdf_engine::text_edit) fn program(ops: &[Op]) -> Option<Program<'_>> {
    if ops.first()?.operator != O::q {
        return None;
    }
    let mut mask = None;
    let mut clipped = false;
    let mut i = 1;
    while i < 64 {
        let op = ops.get(i)?;
        match op.operator {
            O::cm => {}
            O::gs if mask.is_none() => mask = Some(op.operands.first()?.as_name()?),
            O::re
                if !clipped
                    && matches!(ops.get(i + 1)?.operator, O::W | O::WStar)
                    && ops.get(i + 2)?.operator == O::n =>
            {
                clipped = true;
                i += 2;
            }
            O::sh if clipped && ops.get(i + 1)?.operator == O::Q => {
                return Some(Program {
                    len: i + 2,
                    shade: op,
                    mask,
                });
            }
            _ => return None,
        }
        i += 1;
    }
    None
}

fn numbers<const N: usize>(doc: &Document, value: &Object) -> Option<[f64; N]> {
    let values = value.as_array().ok()?;
    if values.len() != N {
        return None;
    }
    let mut result = [0.; N];
    for (slot, item) in result.iter_mut().zip(values) {
        *slot = number_of(resolve(doc, item)?.1).filter(|v| v.abs() <= 1e9)?;
    }
    Some(result)
}

fn shading(doc: &Document, d: &Dictionary) -> Option<()> {
    let coords = get(doc, d, b"Coords")?;
    match get(doc, d, b"ShadingType")?.as_i64().ok()? {
        2 => {
            let [x, y, a, b] = numbers(doc, coords)?;
            if x == a && y == b {
                return None;
            }
        }
        3 => {
            let [x, y, r, a, b, s] = numbers(doc, coords)?;
            if r < 0. || s < 0. || (r == 0. && s == 0.) || (x == a && y == b && r == s) {
                return None;
            }
        }
        _ => return None,
    }
    // Neither the colour function nor the resource is rewritten or evaluated.
    // Restrict the front door to device spaces and exponential/stitching
    // functions. The walker checks the original and output resource hashes.
    if !matches!(
        get(doc, d, b"ColorSpace")?.as_name().ok()?,
        b"DeviceRGB" | b"DeviceGray" | b"DeviceCMYK"
    ) {
        return None;
    }
    let function = get(doc, d, b"Function")?.as_dict().ok()?;
    if !matches!(get(doc, function, b"FunctionType")?.as_i64().ok()?, 2 | 3) {
        return None;
    }
    Some(())
}

fn mask(doc: &Document, d: &Dictionary) -> Option<()> {
    if d.len() > 2
        || d.iter()
            .any(|(k, _)| !matches!(k.as_slice(), b"Type" | b"SMask"))
    {
        return None;
    }
    let sm = get(doc, d, b"SMask")?.as_dict().ok()?;
    if !matches!(
        get(doc, sm, b"S")?.as_name().ok()?,
        b"Alpha" | b"Luminosity"
    ) || sm.has(b"TR")
    {
        return None;
    }
    let form = &get(doc, sm, b"G")?.as_stream().ok()?.dict;
    let group = get(doc, form, b"Group")?.as_dict().ok()?;
    let [x, y, r, t] = numbers(doc, get(doc, form, b"BBox")?)?;
    if get(doc, form, b"Subtype")?.as_name().ok()? != b"Form"
        || get(doc, group, b"S")?.as_name().ok()? != b"Transparency"
        || x >= r
        || y >= t
        || (form.has(b"Matrix") && !super::scan::usable(numbers(doc, get(doc, form, b"Matrix")?)?))
    {
        return None;
    }
    Some(())
}

pub(super) struct Gradient {
    pub start: usize,
    pub last: usize,
    pub rect: Bounds,
    pub ctm: Matrix,
}

fn eligible(
    doc: &Document,
    resources: Res<'_>,
    p: &PaintRecord,
    local: &Program<'_>,
    page: Bounds,
) -> Option<Bounds> {
    let PaintKind::Shading { name, .. } = &p.kind else {
        return None;
    };
    let ClipState::Rect(rect) = p.state.clip else {
        return None;
    };
    if !contains(page, rect, 0.) || p.state.marked.len() != 0 || !super::scan::usable(p.state.ctm) {
        return None;
    }
    let gs = &p.state.gs;
    if gs.blend.as_ref() != b"Normal"
        || gs.overprint != (false, false, 0)
        || gs.ca != 1.
        || p.masked != local.mask.is_some()
        || gs.soft_mask != p.masked
    {
        return None;
    }
    if let Some(key) = local.mask {
        let [(effect, _)] = gs.other.as_ref() else {
            return None;
        };
        if effect.as_ref() != b"SMask" {
            return None;
        }
        let Lookup::Found(entry) = resources.entry(doc, b"ExtGState", key) else {
            return None;
        };
        mask(doc, entry.value.as_dict().ok()?)?;
    } else if !gs.other.is_empty() {
        return None;
    }
    let Lookup::Found(entry) = resources.entry(doc, b"Shading", name) else {
        return None;
    };
    shading(doc, entry.value.as_dict().ok()?)?;
    Some(rect)
}

/// Recover the CTM on entry, not the possibly quite different CTM at sh.
/// Remember whether an outer clip or gs could constrain a later move, even
/// if today's clip happens to fit inside it without any pixel loss.
pub(super) fn find(
    ctx: &SnapshotContext,
    model: &PageModel,
    ops: &[Op],
    paints: &HashMap<usize, &PaintRecord>,
) -> Option<HashMap<usize, Gradient>> {
    let mut found = HashMap::new();
    let doc = ctx.doc();
    let resources = Res::of_page(doc, model.walk.page_id).ok()?;
    let (mut ctm, mut blocked) = (IDENTITY, false);
    let mut stack = Vec::new();
    for (i, op) in ops.iter().enumerate() {
        match op.operator {
            O::q => {
                stack.push((ctm, blocked));
                if blocked || !super::scan::usable(ctm) {
                    continue;
                }
                let Some(local) = program(ops.get(i..)?) else {
                    continue;
                };
                let Some(p) = paints.get(&local.shade.span.start) else {
                    continue;
                };
                let Some(rect) = eligible(doc, resources, p, &local, model.walk.geometry.visible)
                else {
                    continue;
                };
                found.insert(
                    i,
                    Gradient {
                        start: ops.get(i + 1)?.span.start,
                        last: i + local.len - 1,
                        rect,
                        ctm,
                    },
                );
            }
            O::Q => (ctm, blocked) = stack.pop()?,
            O::cm => {
                let mut matrix = [0.; 6];
                for (v, operand) in matrix.iter_mut().zip(&op.operands) {
                    *v = operand.as_number()?;
                }
                ctm = mul(&matrix, &ctm);
            }
            O::gs | O::W | O::WStar => blocked = true,
            O::Tr if op.operands.first()?.as_number()? >= 4. => blocked = true,
            _ => {}
        }
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use crate::pdf_engine::text_edit::{
        engines::RunOpts,
        native_paint::{inspect, plan, NativePaintEdit, NativeRect},
        poppler::{render_page, Raster},
        rewrite::{assemble_page_plan, rebuild_parts, Splice},
        service,
        testkit::producers::{DocBuilder, PageSpec, HELVETICA},
        tests_e2e::{page_parts, E2e},
        tests_plan::{ctx, model},
        verify::verify_proposed,
    };
    use serde_json::json;

    const AXIAL: &str = "q 1 0 0 1 10 10 cm 0 0 80 40 re W n /A sh Q";
    const RADIAL: &str = "q 100 10 40 40 re W* n 1 0 0 1 100 10 cm /Mask gs /R sh Q";

    fn document(stream: &str) -> Vec<u8> {
        let mut d = DocBuilder::new();
        let f = d.add(HELVETICA);
        let func = d.add("<< /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >>");
        let shading = |kind, coords: &str| {
            format!(
                "<< /ShadingType {kind} /ColorSpace /DeviceRGB /Coords [{coords}] \
             /Function {func} 0 R /Extend [true true] >>"
            )
        };
        let a = d.add(&shading(2, "0 0 80 0"));
        let r = d.add(&shading(3, "20 20 0 20 20 20"));
        let bad = d.add(&shading(3, "0 0 -20 60 90 10"));
        let group = d.b.add_stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 40 40] /Resources << >> /Group << /S /Transparency /CS /DeviceGray >>",
            b"1 g 0 0 20 40 re f",
        );
        let mask = d.add(&format!(
            "<< /Type /ExtGState /SMask << /S /Alpha /G {group} 0 R >> >>"
        ));
        let res = format!("/Font << /F1 {f} 0 R >> /Shading << /A {a} 0 R /R {r} 0 R /Bad {bad} 0 R >> /ExtGState << /Mask {mask} 0 R /Alpha << /ca 0.5 >> >>");
        d.page(PageSpec::new(stream.as_bytes(), &res).media(Some("[0 0 200 180]")));
        d.build()
    }

    #[test]
    fn native_gradient_verifier_rejects_forged_resources_and_scope() {
        let c = ctx(document(RADIAL));
        let m = model(&c, 0);
        let verify = |replacement: &str| {
            let mut plan = assemble_page_plan(&m.content, 0, vec![]);
            plan.splices = vec![Splice {
                part: 0,
                joined: 0..RADIAL.len(),
                local: 0..RADIAL.len(),
                bytes: replacement.as_bytes().to_vec(),
            }];
            plan.native_splices = plan.splices.clone();
            plan.native_regions = vec![[100., 10., 140., 50.], [110., 20., 150., 60.]];
            rebuild_parts(&m.content, &mut plan);
            verify_proposed(
                &c,
                (&plan.expected_content(&m.content), &m.walk, &m.runs),
                &plan,
            )
        };
        let moved = RADIAL.replacen("q ", "q 1 0 0 1 10 10 cm ", 1);
        verify(&moved).expect("intact gradient");
        for bad in [
            moved.replace("/R sh", "/A sh"),
            moved.replace("/Mask gs", ""),
            moved.replace("/Mask gs", "/Alpha gs"),
            moved.replace("W* n", "n"),
            moved.replace("/R sh", "/R sh /R sh"),
            moved.replace("10 10 cm", "100 100 cm"),
        ] {
            assert!(verify(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn native_gradient_only_private_bounded_programs_have_geometry() {
        for source in [
            "/A sh",
            "10 10 80 40 re W n /A sh",
            "q 10 10 80 40 re W n /A sh /R sh Q",
            "q 10 10 80 40 re W n /Bad sh Q",
            "q 10 10 80 40 re W n /Alpha gs /A sh Q",
            "q 10 10 80 40 re W n /Mask gs /Mask gs /A sh Q",
            "q 10 10 80 40 re W n q 10 10 60 40 re W n /A sh Q Q",
            "q /Mask gs q 10 10 80 40 re W n /A sh Q Q",
            "q -10 10 80 40 re W n /A sh Q",
            "q 10 10 m 70 50 l 70 10 l h W n /A sh Q",
        ] {
            let c = ctx(document(source));
            let m = model(&c, 0);
            assert!(inspect(&c, &m).is_empty(), "{source}");
        }
        let c = ctx(document(AXIAL));
        let m = model(&c, 0);
        let layers = inspect(&c, &m);
        let [g] = layers.as_slice() else {
            panic!("{layers:?}")
        };
        assert_eq!(g.kind, "gradient");
        assert!(g.fill.is_none() && g.stroke.is_none() && !g.copy_fill && g.copy_path.is_none());
        let mut edit = NativePaintEdit {
            locator: g.locator.clone(),
            ..Default::default()
        };
        edit.fill = Some("#ffffff".into());
        assert!(plan(&c, &m, &[edit.clone()]).is_err());
        edit.fill = None;
        edit.rect = Some(NativeRect {
            x: 170.,
            y: 90.,
            w: 80.,
            h: 40.,
        });
        assert!(plan(&c, &m, &[edit]).is_err());
    }

    fn rgb(raster: &Raster, x: u32, y: u32) -> &[u8] {
        let i = ((raster.h - 1 - y) * raster.w + x) as usize * 3;
        &raster.rgb[i..i + 3]
    }

    #[test]
    fn native_gradient_preview_and_save_move_the_clip_shading_and_soft_mask_together() {
        let Some(t) = E2e::new("native_gradients") else {
            return;
        };
        let bytes = document(&format!(
            "{AXIAL} {RADIAL} BT /F1 12 Tf 20 160 Td (Anchor) Tj ET"
        ));
        let src = t.file("gradients.pdf", &bytes);
        let (fp, page) = t.page(&src, 0);
        let [a, r, _] = page.artwork.as_slice() else {
            panic!("{:?}", page.artwork)
        };
        assert_eq!((a.kind.as_str(), r.kind.as_str()), ("gradient", "gradient"));
        let changes = json!([
            {"locator":a.locator,"turn":1,"rect":{"x":10,"y":70,"w":50,"h":80}},
            {"locator":r.locator,"rect":{"x":110,"y":80,"w":60,"h":40}}
        ]);
        let preview = service::preview_source_edits(
            &t.cache,
            &t.engines,
            &t.temp_root(),
            src.to_str().unwrap(),
            &fp,
            0,
            &[],
            &[],
            &serde_json::from_value::<Vec<_>>(changes.clone()).unwrap(),
        )
        .expect("gradient preview");
        assert!(
            preview.page_problem.is_none() && preview.page_pdf.is_some(),
            "{preview:?}"
        );
        let proof = t.preview_file(&preview, "gradient-preview.pdf");
        let saved = t
            .save(
                &[(&src, "1-z")],
                vec![json!({
                    "kind":"sourcePaint","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
                    "rect":{"x":0,"y":0,"w":200,"h":180},"artwork":changes
                })],
            )
            .unwrap_or_else(|e| panic!("save: {e:?}"));
        assert_eq!(std::fs::read(&src).unwrap(), bytes);
        let render = |path: &std::path::Path| {
            render_page(
                &t.engines,
                path,
                1,
                72,
                t.scratch.dir(),
                &RunOpts::default(),
            )
            .unwrap()
        };
        let before = render(&src);
        let after = render(&saved.path);
        assert_eq!(page_parts(&proof, 0), page_parts(&saved.path, 0));
        assert!(render(&proof).rgb == after.rgb);
        for pdf in [&proof, &saved.path] {
            t.assert_checks_clean(pdf);
            assert_eq!(t.words(pdf, 0), "Anchor");
        }
        let content = String::from_utf8(page_parts(&saved.path, 0).concat()).unwrap();
        assert_eq!(content.matches("/A sh").count(), 1);
        assert_eq!(content.matches("/Mask gs /R sh").count(), 1);
        assert!(!content.contains(" Do"));
        let (_, reopened) = t.page(&saved.path, 0);
        let [a, r, _] = reopened.artwork.as_slice() else {
            panic!("{:?}", reopened.artwork)
        };
        assert_eq!(
            (a.rect.x, a.rect.y, a.rect.w, a.rect.h),
            (10., 70., 50., 80.)
        );
        assert_eq!(
            (r.rect.x, r.rect.y, r.rect.w, r.rect.h),
            (110., 80., 60., 40.)
        );
        assert!(rgb(&before, 15, 30)[0] > 210 && rgb(&before, 85, 30)[2] > 210);
        assert_eq!(rgb(&after, 15, 30), [255, 255, 255]);
        assert!(rgb(&after, 35, 145)[0] > 210 && rgb(&after, 35, 75)[2] > 210);
        assert_ne!(rgb(&before, 110, 30), [255, 255, 255]);
        assert_eq!(rgb(&after, 110, 30), [255, 255, 255]);
        assert_ne!(rgb(&after, 125, 100), [255, 255, 255]);
        assert_eq!(rgb(&after, 155, 100), [255, 255, 255]);
    }
}
