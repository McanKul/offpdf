//! A second step after ordinary source rewrites. Move only
//! whole image/text envelopes; the gaps retain their exact vector programs,
//! comments and whitespace. All positions are in the joined page buffer.
use super::{Bounds, NativePlan, Span, Splice};
use crate::pdf_engine::text_edit::lexer::{is_delimiter, is_whitespace};
use crate::pdf_engine::{text_edit::rewrite::PagePlan, validate_output::content_digest};

#[derive(Clone)]
pub(super) struct Order {
    pub part: usize,
    pub members: Vec<(Span, bool)>,
    pub target: Vec<usize>,
}

#[derive(Debug, Clone)]
struct Chunk {
    regular: Span,
    final_span: Span,
    within_stack: bool,
}

#[derive(Debug, Default, Clone)]
pub(in crate::pdf_engine::text_edit) struct Relocations {
    by_final: Vec<Chunk>,
    by_regular: Vec<Chunk>,
    pub order_regions: Vec<Bounds>,
}

const BOUNDARY: &str = "The layer cannot be separated from the surrounding PDF instructions.";

/// Map envelope edges through the sorted source splices. A vector insertion
/// at an edge belongs to the *gap*. Prefix/suffix edits on a bare Do, in
/// contrast, must travel with the Do.
struct Edges<'a> {
    splices: &'a [Splice],
    shifts: Vec<isize>,
}

impl<'a> Edges<'a> {
    fn new(splices: &'a [Splice]) -> Self {
        let mut shifts = vec![0];
        let mut delta = 0;
        for s in splices {
            delta += s.bytes.len() as isize - s.joined.len() as isize;
            shifts.push(delta);
        }
        Self { splices, shifts }
    }

    fn at(&self, pos: usize, after_insert: bool) -> Result<usize, &'static str> {
        let k = self.splices.partition_point(|s| {
            s.joined.start < pos || (after_insert && s.joined.start == pos && s.joined.is_empty())
        });
        if k > 0 && self.splices[k - 1].joined.end > pos {
            return Err(BOUNDARY);
        }
        pos.checked_add_signed(self.shifts[k]).ok_or(BOUNDARY)
    }
}

impl NativePlan {
    pub(in crate::pdf_engine::text_edit) fn restack(
        self,
        plan: &mut PagePlan,
    ) -> Result<(), &'static str> {
        if self.orders.is_empty() {
            return Ok(());
        }
        let edges = Edges::new(&plan.splices);
        let mut orders = self.orders.into_iter().peekable();
        let mut chunks = Vec::new();
        let mut start = 0;
        let mut output_start = 0;
        for (part_id, part) in plan.expected_parts.iter_mut().enumerate() {
            let end = start + part.len();
            let changed = orders.peek().is_some_and(|order| order.part == part_id);
            if !changed && output_start == start {
                start = end + 1;
                output_start = start;
                continue;
            }
            // Copy from the immutable, fully edited joined buffer. Even a
            // later, unchanged part can shift when a separator was necessary.
            part.clear();
            let mut copy = |source: Span, within_stack: bool| -> Result<(), &'static str> {
                if source.start < start || source.end > end || source.end < source.start {
                    return Err(BOUNDARY);
                }
                if source.is_empty() {
                    return Ok(());
                }
                let data = plan.expected_joined.get(source.clone()).ok_or(BOUNDARY)?;
                // ET/Im Do is legal. Its inverse must be /Im Do BT, not
                // /Im DoBT. Only separate tokens at an actual join.
                let regular = |b: u8| !is_whitespace(b) && !is_delimiter(b);
                if part.last().copied().is_some_and(regular) && regular(data[0]) {
                    part.push(b' ');
                }
                let dest = output_start + part.len();
                part.extend_from_slice(data);
                chunks.push(Chunk {
                    final_span: dest..dest + source.len(),
                    regular: source,
                    within_stack,
                });
                Ok(())
            };
            let mut cursor = start;
            while let Some(order) = orders.next_if(|order| order.part == part_id) {
                let mut slots = Vec::with_capacity(order.members.len());
                for (span, photo) in &order.members {
                    let bare = *photo
                        && plan.images.iter().any(|im| {
                            im.span == *span
                                && !im.remove
                                && im.replacement.is_none()
                                && im.covered == im.span
                        });
                    let range = edges.at(span.start, !bare)?..edges.at(span.end, bare)?;
                    if range.is_empty()
                        || range.start < start
                        || range.end > end
                        || slots
                            .last()
                            .is_some_and(|prev: &Span| prev.end > range.start)
                    {
                        return Err(BOUNDARY);
                    }
                    slots.push(range);
                }
                copy(cursor..slots.first().ok_or(BOUNDARY)?.start, false)?;
                for (i, k) in order.target.into_iter().enumerate() {
                    if i > 0 {
                        copy(slots[i - 1].end..slots[i].start, true)?;
                    }
                    copy(slots.get(k).ok_or(BOUNDARY)?.clone(), true)?;
                }
                cursor = slots.last().ok_or(BOUNDARY)?.end;
            }
            copy(cursor..end, false)?;
            if changed && !plan.edited_parts.contains(&part_id) {
                plan.edited_parts.push(part_id);
            }
            start = end + 1;
            output_start += part.len() + 1;
        }
        if orders.next().is_some() {
            return Err(BOUNDARY);
        }
        plan.edited_parts.sort_unstable();
        plan.expected_joined.clear();
        for (i, bytes) in plan.expected_parts.iter().enumerate() {
            if i > 0 {
                plan.expected_joined.push(b'\n');
            }
            plan.expected_joined.extend_from_slice(bytes);
        }
        plan.expected_page_digest = content_digest(&plan.expected_parts.concat());
        let mut regular = chunks.clone();
        regular.sort_unstable_by_key(|chunk| chunk.regular.start);
        plan.relocations = Relocations {
            by_regular: regular,
            by_final: chunks,
            order_regions: self.order_regions,
        };
        Ok(())
    }
}

/// Translate only the span metadata used by the ordinary verifier. Never
/// reconstruct or reparse a substitute for the actual staged PDF.
impl Relocations {
    pub fn active(&self) -> bool {
        !self.by_final.is_empty()
    }

    pub fn includes(&self, span: &Span) -> bool {
        let i = self
            .by_regular
            .partition_point(|c| c.regular.end <= span.start);
        self.by_regular.get(i).is_some_and(|c| {
            c.within_stack && c.regular.start <= span.start && span.end <= c.regular.end
        })
    }

    pub fn probe_position(&self, end: usize) -> usize {
        let i = self.by_regular.partition_point(|c| c.regular.end < end);
        self.by_regular
            .get(i)
            .filter(|c| c.regular.start < end)
            .map_or(end, |c| c.final_span.start + (end - c.regular.start))
    }

    pub fn translate(&self, span: &mut Span, to_regular: bool) -> Result<(), &'static str> {
        let chunks = if to_regular {
            &self.by_final
        } else {
            &self.by_regular
        };
        let i = chunks.partition_point(|c| {
            let source = if to_regular {
                &c.final_span
            } else {
                &c.regular
            };
            source.end <= span.start
        });
        let Some(chunk) = chunks.get(i) else {
            return Ok(());
        };
        let (source, target) = if to_regular {
            (&chunk.final_span, &chunk.regular)
        } else {
            (&chunk.regular, &chunk.final_span)
        };
        if span.end <= source.start {
            return Ok(());
        }
        if span.start < source.start || span.end > source.end || span.start >= span.end {
            return Err(BOUNDARY);
        }
        *span =
            target.start + (span.start - source.start)..target.start + (span.end - source.start);
        Ok(())
    }
}
