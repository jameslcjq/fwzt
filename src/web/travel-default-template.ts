// System-wide default travel print offsets & field templates calibrated from 沭阳塘沟高级中学 (2026-12-09).
// Effective printed offset = BASE_TRAVEL_OFFSET[type] + userOffset (so UI starts cleanly at 0, 0).
import type { TravelTemplates, TravelTemplateType } from './travel-template-layout'

export const BASE_TRAVEL_OFFSET: Record<TravelTemplateType, { x: number; y: number }> = {
  approval: { x: 15, y: 5 },
  reimbursement: { x: 25, y: 25 },
  'school-expense': { x: 2, y: 15 },
  'school-audit': { x: 50, y: 15 },
}

const DEFAULT_TRAVEL_TEMPLATES_DATA: TravelTemplates = {
  "version": 1,
  "forms": {
    "approval": {
      "fields": {
        "table:1/tbody:1/tr:6/td:2": {
          "x": -8.8,
          "y": 2.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:2/td:2": {
          "x": -14.6,
          "y": 1.6,
          "fontPt": null,
          "widthMm": 58.5,
          "heightMm": 4.2,
          "align": "original",
          "wrap": false
        },
        "div:2/span:2": {
          "x": -1.9,
          "y": 9.8,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:3/td:1": {
          "x": -3.4,
          "y": -1.1,
          "fontPt": null,
          "widthMm": 43.4,
          "heightMm": 5.3,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:4/td:1": {
          "x": -3.7,
          "y": 0,
          "fontPt": null,
          "widthMm": 38.1,
          "heightMm": 4.2,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:5/td:1": {
          "x": -4.2,
          "y": -0.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:2/td:2/span:2": {
          "x": -1.3,
          "y": 1.5,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:2/td:2/span:1": {
          "x": -22.4,
          "y": 1.3,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:1/td:2": {
          "x": -6.7,
          "y": -2.7,
          "fontPt": null,
          "widthMm": 30.8,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:3/td:1/span:2": {
          "x": -1.3,
          "y": 1,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:3/td:1/span:1": {
          "x": -22.4,
          "y": 1,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:4/td:1/span:1": {
          "x": -22.4,
          "y": 0.5,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:4/td:1/span:2": {
          "x": -1.3,
          "y": 0.5,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:5/td:1/span:1": {
          "x": -22.4,
          "y": 0,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:5/td:1/span:2": {
          "x": -1.3,
          "y": 0,
          "fontPt": 11,
          "widthMm": 35,
          "heightMm": 5,
          "align": "left",
          "wrap": false
        },
        "table:1/tbody:1/tr:1/td:4": {
          "x": 1.4,
          "y": -5.3,
          "fontPt": null,
          "widthMm": 40,
          "heightMm": 10,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:2/td:4": {
          "x": 9.8,
          "y": -6.3,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:6/td:4": {
          "x": 4.6,
          "y": 0.9,
          "fontPt": null,
          "widthMm": 20,
          "heightMm": 6,
          "align": "original",
          "wrap": false
        },
        "div:2/span:2/span:3": {
          "x": 10.5,
          "y": 11.8,
          "fontPt": 11,
          "widthMm": 5,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "div:2/span:2/span:5": {
          "x": 13,
          "y": 11.7,
          "fontPt": 11,
          "widthMm": 5,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "div:2/span:2/span:1": {
          "x": 10.4,
          "y": 11.7,
          "fontPt": 11,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:6/td:2/span:1": {
          "x": -4.6,
          "y": 7.5,
          "fontPt": null,
          "widthMm": 5,
          "heightMm": 5,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:6/td:2/span:2": {
          "x": -2.9,
          "y": 7.5,
          "fontPt": null,
          "widthMm": 5,
          "heightMm": 5,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:6/td:2/span:3": {
          "x": -2.3,
          "y": 7.5,
          "fontPt": null,
          "widthMm": 5,
          "heightMm": 5,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:6/td:2/span:4": {
          "x": 1.5,
          "y": 7.5,
          "fontPt": null,
          "widthMm": 5,
          "heightMm": 5,
          "align": "original",
          "wrap": false
        }
      }
    },
    "reimbursement": {
      "fields": {
        "table:1/tbody:1/tr:4/td:1": {
          "x": -1,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:5/td:1": {
          "x": -1,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:6/td:1": {
          "x": -1,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:7/td:1": {
          "x": -1,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:4/td:3": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:5/td:3": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:6/td:3": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:7/td:3": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:4/td:6": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:5/td:6": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:6/td:6": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:7/td:6": {
          "x": 0,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": true
        },
        "table:1/tbody:1/tr:11/td:3": {
          "x": -5.5,
          "y": 2.5,
          "fontPt": null,
          "widthMm": 38.7,
          "heightMm": null,
          "align": "original",
          "wrap": false
        }
      }
    },
    "school-expense": {
      "fields": {
        "table:2/tbody:1/tr:10/td:1/span:1/span:6/span:1": {
          "x": 7.6,
          "y": 3.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:1/span:1/span:5/span:1": {
          "x": 6.4,
          "y": 3.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:1/span:1/span:4/span:1": {
          "x": 5.3,
          "y": 3.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:1/span:1/span:3/span:1": {
          "x": 4.1,
          "y": 3.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:1/span:1/span:2/span:1": {
          "x": 3,
          "y": 3.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:1/span:1/span:1/span:1": {
          "x": 1.8,
          "y": 3.4,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:2": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:1": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:1": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:1": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:3": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:2": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:2": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:2": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:4": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:3": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:3": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:3": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:5": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:4": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:4": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:4": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:6": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:5": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:5": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:5": {
          "x": 0.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:7": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:6": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:6": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:6": {
          "x": 0,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:8": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:7": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:7": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:7": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:9": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:8": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:8": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:8": {
          "x": 2.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:10": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:9": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:9": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:9": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:11": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:10": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:10": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:10": {
          "x": 3,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:12": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:11": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:11": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:11": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:13": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:12": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:12": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:12": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:18": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:19": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:20": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:21": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:22": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:23": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:17": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:18": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:19": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:20": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:21": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:22": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:17": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:18": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:19": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:20": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:21": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:22": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:17": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:18": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:19": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:20": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:21": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:22": {
          "x": 12.5,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:4": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:5": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:6": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:7": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:8": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:9": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:10/td:10": {
          "x": 12.5,
          "y": 13,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:6/td:14": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:7/td:13": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:8/td:13": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:9/td:13": {
          "x": 6,
          "y": 6.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:2/tbody:1/tr:2/td:1": {
          "x": 0,
          "y": 2.5,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "div:2/span:4": {
          "x": 31.4,
          "y": 31.8,
          "fontPt": 9,
          "widthMm": 33.5,
          "heightMm": 13.5,
          "align": "original",
          "wrap": true
        }
      }
    },
    "school-audit": {
      "fields": {
        "table:1/tbody:1/tr:4/td:1": {
          "x": 13.2,
          "y": 2.7,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:1/td:1": {
          "x": 11.4,
          "y": 0,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        },
        "table:1/tbody:1/tr:2/td:2": {
          "x": 23.5,
          "y": 0.3,
          "fontPt": null,
          "widthMm": null,
          "heightMm": null,
          "align": "original",
          "wrap": false
        }
      }
    }
  }
}

export function defaultTravelTemplates(): TravelTemplates {
  return JSON.parse(JSON.stringify(DEFAULT_TRAVEL_TEMPLATES_DATA)) as TravelTemplates
}
