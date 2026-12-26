import contextlib
import datetime
import io
import json
import os
import sys
from zoneinfo import ZoneInfo

ET = ZoneInfo('America/New_York')

def main():
    symbol = sys.argv[1]
    count = int(sys.argv[2]) if len(sys.argv) > 2 else 480
    if not symbol.isalpha() or not symbol.isupper() or len(symbol) > 5:
        raise SystemExit('bad symbol')
    host = os.environ.get('MOOMOO_OPEND_HOST', '127.0.0.1')
    port = int(os.environ.get('MOOMOO_OPEND_PORT', '18081'))
    noise = io.StringIO()
    with contextlib.redirect_stdout(noise):
        from moomoo import OpenQuoteContext, KLType, AuType, Session, RET_OK
        ctx = OpenQuoteContext(host=host, port=port)
        try:
            ret, state = ctx.get_global_state()
            if ret != RET_OK:
                return {'error': f'OpenD cannot connect: {state}'}
            if not state.get('qot_logined'):
                return {'error': 'OpenD is not logged in to quotes'}
            now = datetime.datetime.now(ET)
            start = (now - datetime.timedelta(days=4)).strftime('%Y-%m-%d')
            end = now.strftime('%Y-%m-%d')
            rows, key, pages = [], None, 0
            while True:
                ret, data, key = ctx.request_history_kline(f'US.{symbol}', start=start, end=end, ktype=KLType.K_1M, autype=AuType.NONE,
                                                           max_count=1000, page_req_key=key, session=Session.ALL)
                if ret != RET_OK:
                    return {'error': f'OpenD candles: {data}'}
                rows.extend(data[['time_key', 'open', 'high', 'low', 'close']].itertuples(index=False, name=None))
                pages += 1
                if key is None or pages >= 12:
                    break
        finally:
            ctx.close()
    bars = []
    for time_key, o, h, l, c in rows[-count:]:
        t = datetime.datetime.strptime(time_key, '%Y-%m-%d %H:%M:%S').replace(tzinfo=ET)
        bars.append({'stamp': int(t.timestamp() * 1000), 'open': float(o), 'high': float(h), 'low': float(l), 'close': float(c)})
    return {'symbol': symbol, 'bars': bars, 'serverVer': state.get('server_ver'), 'marketUs': state.get('market_us')}

if __name__ == '__main__':
    try:
        out = main()
    except SystemExit:
        raise
    except Exception as error:
        out = {'error': f'{type(error).__name__}: {error}'}
    print('JSON:' + json.dumps(out, ensure_ascii=False))
