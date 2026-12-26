## The third reading

The eight o’clock entry was blank. A cargo boat had spent the hour unloading in front of the gauge. All the attendant could see from the bank was the red paint at the top, so she pencilled a small circle in the log. By the time she could read the scale again, it was nine.

When the trainee typed the six [handwritten entries](#手写记录) into a spreadsheet, he put a zero where the circle was. On the printout the line plunged right off the page. They brought out the log and checked it line by line. Here’s the version they kept.[1](#fn:1)

*Figure 1. Time of day runs along the horizontal axis and water level in metres up the vertical axis. The dashed line marks the missing reading.*

## The handwritten log

| Time | Level (m) | Record ID | Landing | Scale in view | Method | Review | Notes |
|---|---:|---|---|---|---|---|---|
| 06:00 | 1.24 | NORTH-0421-0600 | North | Full | Visual | Confirmed | Calm water |
| 07:00 | 1.30 | NORTH-0421-0700 | North | Full | Visual | Confirmed | A small boat passed |
| 08:00 |  | NORTH-0421-0800 | North | Top edge | No reading | Left blank | Cargo boat in the way (<bdi lang="ar" dir="rtl">محجوب</bdi>) |
| 09:00 | 1.44 | NORTH-0421-0900 | North | Full | Visual | Confirmed | Berth clear |
| 10:00 | 1.48 | NORTH-0421-1000 | North | Full | Visual | Confirmed | East wind |
| 11:00 | 1.42 | NORTH-0421-1100 | North | Full | Visual | Confirmed | Light rain |

### What to do with the blank cell

1. Keep the observation time.
   - Give the reading and the notes separate columns.
   - If the scale is hard to see, say why in the notes.
2. Find the time between consecutive valid readings.
3. Leave a gap in the line wherever a reading is missing.

## How fast did the water rise?

Two hours passed between seven and nine. The water rose by $1.44 - 1.30 = 0.14$ metres. Divide the difference between the readings by the elapsed time to find the average rate of change.[2](#fn:2)

At a steady rate the water would have reached 1.37 metres by eight. The table alone can’t tell us what actually happened that hour.

### Keeping the missing value in the code

Here, `null` means there was no reading. Converting it with `Number(null)` would give us zero and put that plunge back on the graph.

> The day they checked the log, the trainee circled the eight o’clock cell and pinned the sheet beside the desk. Whoever took over the next morning would know what the little circle meant.

## Notes

- [1] These observations are fictional. Each of the five solid dots corresponds to a reading in the table. On the bilingual handover sheet, <bdi lang="ar" dir="rtl">محجوب</bdi> means the view was blocked. [Back to the graph](#fnref:1)
- [2] Time is measured in hours here. To use minutes, convert the denominator as well. [Back to the calculation](#fnref:2)
