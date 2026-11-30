export function appendLapComparisonTables(container, selected, labels, valuesForLap) {
  const columnsPerTable = 4;
  for (let offset = 0; offset < selected.length; offset += columnsPerTable) {
    const group = selected.slice(offset, offset + columnsPerTable);
    const table = document.createElement("table");
    table.className = "report-comparison";
    const head = document.createElement("thead"), heading = document.createElement("tr");
    const metric = document.createElement("th");
    metric.scope = "col"; metric.textContent = "指标"; heading.append(metric);
    const values = group.map(({lap, number}) => {
      const cell = document.createElement("th");
      cell.scope = "col"; cell.textContent = `第 ${number} 圈`; heading.append(cell);
      return valuesForLap(lap, number - 1);
    });
    head.append(heading); table.append(head);
    const body = document.createElement("tbody");
    labels.slice(1).forEach((label, index) => {
      const row = document.createElement("tr"), name = document.createElement("th");
      name.scope = "row"; name.textContent = label; row.append(name);
      for (const column of values) {
        const cell = document.createElement("td");
        cell.textContent = String(column[index + 1]); row.append(cell);
      }
      body.append(row);
    });
    table.append(body); container.append(table);
  }
}
