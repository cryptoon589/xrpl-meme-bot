"""Read-only summary of a single B7 shadow ledger."""
import collections
import json
import pathlib
import statistics
import sys

def summarize(rows):
    actions = collections.Counter()
    profits = collections.Counter()
    closed = []
    seen = set()
    last = None
    for row in rows:
        if row['schema'] != 1 or (last and last['at'] > row['at']):
            raise ValueError('Invalid B7 history')
        actions[row['action']] += 1
        if 'profitXRP' in row:
            if row['id'] in seen or row['position'] is not None:
                raise ValueError('Duplicate or incomplete close')
            seen.add(row['id'])
            profits[':'.join(row['id'].split(':')[:2])] += row['profitXRP']
            closed.append(row['profitXRP'])
        last = row
    return dict(simulationOnly=True, actions=actions, closed=len(closed),
                positive=sum(x > 0 for x in closed), distinctIssues=len(profits),
                realizedXRP=sum(closed) if closed else None,
                medianXRP=statistics.median(closed) if closed else None,
                withoutBestIssueXRP=sum(closed)-max(profits.values()) if len(profits)>1 else None,
                cashXRP=last['cashXRP'] if last else None,
                openPosition=last['position'] if last else None,
                lastEventMs=last['at'] if last else None)

if __name__ == '__main__':
    root = pathlib.Path(sys.argv[1] if len(sys.argv)>1 else '.')
    with (root/'data/b7-shadow/portfolio.jsonl').open() as f:
        print(json.dumps(summarize(json.loads(line) for line in f), indent=2))
