//! Eligibility checks for native image masks independent of the resource name.
use super::*;

#[test]
fn a_verified_plane_moves_but_does_not_change_the_public_source_classifier() {
    let c = ctx(page_with_image(PLACE, true));
    let m = model(&c, 0);
    let class = classify_source_page(&c, &m, None);
    assert_eq!(class.occurrences[0].reason, Some(TextReason::MaskedImage));
    let dto = crate::pdf_engine::text_edit::dto::page_text(&c, &m, &class);
    assert!(dto.images[0].movable);
    assert_eq!(dto.images[0].reason, None);
    let out = plan(&c, &m, span_of(&m, false), 10.0, 0.0);
    assert!(out.plan.is_some(), "{:?}", out.verdicts);
}

#[test]
fn a_forged_resource_name_cannot_authorize_malformed_or_unsupported_planes() {
    use crate::pdf_engine::text_edit::testkit::pdf::zlib;
    const MASK: &str = "/Type /XObject /Subtype /Image /Width 2 /Height 2 \
                        /ColorSpace /DeviceGray /BitsPerComponent 8";
    for (image_extra, mask_extra, alpha, colors) in [
        ("", "", vec![0; 3], PIXELS),
        ("", "", vec![0; 5], PIXELS),
        ("", "", vec![0; 4], &PIXELS[..11]),
        ("", "/Matte [1 0 0]", vec![0; 4], PIXELS),
        ("", "/Decode [1 0]", vec![0; 4], PIXELS),
        ("", "/SMask /None", vec![0; 4], PIXELS),
        ("", "/ImageMask true", vec![0; 4], PIXELS),
        ("", "/F (elsewhere)", vec![0; 4], PIXELS),
        ("", "/Filter /DCTDecode", vec![0; 4], PIXELS),
        ("", "/Filter /FlateDecode", zlib(&[0; 3]), PIXELS),
        ("", "/Filter /FlateDecode", zlib(&[0; 5]), PIXELS),
        (
            "",
            "/Filter /FlateDecode",
            [zlib(&[0; 4]), vec![0]].concat(),
            PIXELS,
        ),
        (
            "",
            "/Filter /FlateDecode /DecodeParms << /Predictor 12 >>",
            zlib(&[0; 4]),
            PIXELS,
        ),
        ("/Mask [0 0 0 0 0 0]", "", vec![0; 4], PIXELS),
        ("/SMaskInData 1", "", vec![0; 4], PIXELS),
        ("/ImageMask true", "", vec![0; 4], PIXELS),
        ("/Filter /FlateDecode", "", vec![0; 4], PIXELS),
    ] {
        let mut d = DocBuilder::new();
        let mask = d.b.add_stream(&format!("{MASK} {mask_extra}"), &alpha);
        let img = d.b.add_stream(
            &format!("{IMG_DICT} /SMask {mask} 0 R {image_extra}"),
            colors,
        );
        d.page(PageSpec::new(
            b"q 40 0 0 40 72 400 cm /OffPDFImage0 Do Q",
            &format!("/XObject << /OffPDFImage0 {img} 0 R >>"),
        ));
        let c = ctx(d.build());
        let m = model(&c, 0);
        let class = classify_source_page(&c, &m, None);
        let dto = crate::pdf_engine::text_edit::dto::page_text(&c, &m, &class);
        assert!(!dto.images[0].movable, "{image_extra} {mask_extra}");
        let out = plan(&c, &m, span_of(&m, false), 10.0, 0.0);
        let p = out.verdicts[0].problem.as_ref().expect("refused");
        assert_eq!(p.reason, Some(TextReason::MaskedImage));
        assert!(out.plan.is_none());
    }
}

#[test]
fn mismatched_planes_and_invalid_stencil_rows_stay_read_only() {
    for (key, dict, samples) in [
        (
            "SMask",
            "/Width 1 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8",
            4,
        ),
        (
            "SMask",
            "/Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8",
            12,
        ),
        ("Mask", "/Width 2 /Height 2 /ImageMask true", 1),
        (
            "Mask",
            "/Width 2 /Height 2 /ImageMask true /BitsPerComponent 8",
            4,
        ),
        (
            "Mask",
            "/Width 2 /Height 2 /ImageMask true /ColorSpace /DeviceGray",
            2,
        ),
    ] {
        let mut d = DocBuilder::new();
        let mask =
            d.b.add_stream(&format!("/Subtype /Image {dict}"), &vec![0; samples]);
        let img =
            d.b.add_stream(&format!("{IMG_DICT} /{key} {mask} 0 R"), PIXELS);
        d.page(PageSpec::new(
            PLACE,
            &format!("/XObject << /Im0 {img} 0 R >>"),
        ));
        let c = ctx(d.build());
        let m = model(&c, 0);
        let out = plan(&c, &m, span_of(&m, false), 10.0, 0.0);
        assert_eq!(
            out.verdicts[0].problem.as_ref().unwrap().reason,
            Some(TextReason::MaskedImage)
        );
        assert!(out.plan.is_none());
    }
}

#[test]
fn cached_alpha_proof_does_not_remove_an_extgstate_mask_on_the_next_do() {
    let mut d = DocBuilder::new();
    let mask = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8",
        &[0, 127, 255, 0],
    );
    let group = d.b.add_stream(
        "/Type /XObject /Subtype /Form /BBox [0 0 40 40] /Group << /S /Transparency /CS /DeviceGray >>",
        b"1 g 0 0 20 20 re f",
    );
    let image =
        d.b.add_stream(&format!("{IMG_DICT} /SMask {mask} 0 R"), PIXELS);
    d.page(PageSpec::new(
        b"q 40 0 0 40 10 40 cm /Im0 Do Q q 40 0 0 40 80 40 cm /G gs /Im0 Do Q",
        &format!("/XObject << /Im0 {image} 0 R >> /ExtGState << /G << /SMask << /S /Alpha /G {group} 0 R >> >> >>"),
    ));
    let c = ctx(d.build());
    let m = model(&c, 0);
    let class = classify_source_page(&c, &m, None);
    let dto = crate::pdf_engine::text_edit::dto::page_text(&c, &m, &class);
    assert!(dto.images[0].movable);
    assert!(!dto.images[1].movable);
    let span = m.walk.paints[1].span.clone().unwrap();
    let out = plan(&c, &m, span, 10.0, 0.0);
    assert_eq!(
        out.verdicts[0].problem.as_ref().unwrap().reason,
        Some(TextReason::MaskedImage)
    );
    assert!(out.plan.is_none());
}
