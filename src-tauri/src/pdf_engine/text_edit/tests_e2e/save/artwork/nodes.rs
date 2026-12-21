use super::*;

#[test]
fn native_nodes_change_handles_in_a_transformed_compound_path_without_flattening() {
    let Some(t) = E2e::new("native_nodes") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    d.page(
        PageSpec::new(
            b"q 0 1 -1 0 155 15 cm 1 0 0 rg 0 0 1 RG [4 2] 1 d 2 w 1 j
          0 0 m 0 110 90 110 90 0 c h 35 18 20 16 re B* Q
          BT /F1 14 Tf 20 140 Td (Anchor) Tj ET",
            &format!("/Font << /F1 {f} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let original = d.build();
    let src = t.file("nodes.pdf", &original);
    let (fp, page) = t.page(&src, 0);
    let first = &page.artwork[0];
    let mut path = first.copy_path.as_ref().unwrap().path.clone();
    path.commands[1][1] = 0.7;
    let edits = json!([{"locator":first.locator, "path":path}]);
    let saved = both(&t, &src, &fp, edits);
    assert_eq!(std::fs::read(&src).unwrap(), original);
    assert!(pixels(&t, &src).rgb != pixels(&t, &saved).rgb);
    let (_, reopened) = t.page(&saved, 0);
    assert_eq!(reopened.artwork.len(), page.artwork.len());
    let after = &reopened.artwork[0];
    assert_eq!(after.rect, first.rect);
    assert_eq!(after.copy_path.as_ref().unwrap().path, path);
    assert_eq!(after.stroke, first.stroke);
    assert_eq!(after.fill, first.fill);
    assert!(image_streams(&saved).is_empty());
}
