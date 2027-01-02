//! GIfTI surface, metric, and label I/O backed by `neurodesk-gifti`.

pub use neurodesk_gifti::{
    read_label as read_label_gifti, read_metric as read_metric_gifti,
    read_surface as read_surface_gifti, write_label as write_label_gifti,
    write_metric as write_metric_gifti, write_surface as write_surface_gifti,
    LabelEntry as GiftiLabelEntry, LabelGifti, MetricGifti, SurfaceMesh,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn gifti_surface_and_label_round_trip() {
        let mut meta = BTreeMap::new();
        meta.insert(
            "AnatomicalStructurePrimary".to_string(),
            "HippocampusLeft".to_string(),
        );
        let mesh = SurfaceMesh {
            points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            faces: vec![[0, 1, 2]],
            metadata: meta.clone(),
        };
        let bytes = write_surface_gifti(&mesh).unwrap();
        let read = read_surface_gifti(&bytes).unwrap();
        assert_eq!(read.points.len(), 3);
        assert_eq!(read.faces, vec![[0, 1, 2]]);
        assert_eq!(
            read.metadata
                .get("AnatomicalStructurePrimary")
                .map(String::as_str),
            Some("HippocampusLeft")
        );

        let lbl = LabelGifti {
            values: vec![0, 1, 2],
            labels: vec![
                GiftiLabelEntry {
                    key: 0,
                    name: "BG".into(),
                    rgba: [0.0, 0.0, 0.0, 0.0],
                },
                GiftiLabelEntry {
                    key: 1,
                    name: "Sub".into(),
                    rgba: [1.0, 0.0, 0.0, 1.0],
                },
            ],
            metadata: meta,
        };
        let lbytes = write_label_gifti(&lbl).unwrap();
        let lread = read_label_gifti(&lbytes).unwrap();
        assert_eq!(lread.values, vec![0, 1, 2]);
        assert_eq!(lread.labels.len(), 2);
        assert_eq!(lread.labels[1].name, "Sub");
    }
}
