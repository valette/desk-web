'use strict';
/**
 * Integration test: launches a real desk server with a custom DESK_ROOTDIR and
 * exercises the desk-web promise API against it over Socket.IO.
 */
const { test } = require( 'node:test' );
const assert = require( 'node:assert' );
const { spawn } = require( 'node:child_process' );
const { mkdtempSync, rmSync } = require( 'node:fs' );
const { tmpdir } = require( 'node:os' );
const path = require( 'node:path' );
const net = require( 'node:net' );

const DESK_DIR = path.resolve( __dirname, '..', '..', 'desk' );
const rootDir = mkdtempSync( path.join( tmpdir(), 'desk-web-test-' ) );

function freePort () {
	return new Promise( resolve => {
		const srv = net.createServer();
		srv.listen( 0, () => {
			const port = srv.address().port;
			srv.close( () => resolve( port ) );
		} );
	} );
}

// Polls until cond() is true. Live actionEvent arrives while a run is executing,
// but a CACHED response is instead replayed to the listener asynchronously after
// the run promise resolves, so assertions must wait for the stream either way.
async function waitFor ( cond, ms = 3000 ) {
	const t0 = Date.now();
	while ( Date.now() - t0 < ms ) {
		if ( cond() ) return true;
		await new Promise( r => setTimeout( r, 50 ) );
	}
	return cond();
}

test( 'desk-web works against a live desk server (DESK_ROOTDIR)', async () => {
	const port = await freePort();
	const child = spawn( process.execPath, [ path.join( DESK_DIR, 'desk.js' ) ], {
		env : {
			...process.env,
			DESK_ROOTDIR : rootDir,
			DESK_SINGLE : '1',
			PORT : String( port )
		},
		stdio : [ 'ignore', 'pipe', 'pipe' ]
	} );
	let serverLog = '';
	child.stdout.on( 'data', d => { serverLog += d; } );
	child.stderr.on( 'data', d => { serverLog += d; } );

	// Wait for the server to accept connections.
	const baseURL = 'http://localhost:' + port + '/';
	let up = false;
	for ( let i = 0; i < 50 && !up; i++ ) {
		await new Promise( r => setTimeout( r, 200 ) );
		try {
			await fetch( baseURL );
			up = true;
		} catch ( e ) {}
	}
	if ( !up ) {
		child.kill();
		throw new Error( 'desk server did not start:\n' + serverLog );
	}

	let lib;
	let failed = false;
	try {
		lib = require( path.resolve( __dirname, '..', 'dist/desk-web.cjs' ) );
		const { Actions, FileSystem } = lib;

		await Actions.connect( { baseURL, username : process.env.USER, password : 'password' } );

		// Settings / actions list
		const settings = Actions.getSettings();
		assert.ok( !settings.not_initialised, 'settings initialised' );
		assert.ok( settings.actions.mkdirp, 'mkdirp action present' );

		// FileSystem round-trip (exposed directories are "data" and "code" by default)
		await FileSystem.writeFile( 'data/test.txt', 'hello from desk-web\n' );
		assert.strictEqual( await FileSystem.readFile( 'data/test.txt' ), 'hello from desk-web\n' );
		assert.strictEqual( await FileSystem.exists( 'data/test.txt' ), true );

		await FileSystem.mkdirp( 'data/desk-web-sub' );
		const listing = await FileSystem.readDir( 'data' );
		assert.ok( listing.some( f => f.name === 'desk-web-sub' ), 'mkdirp created directory' );

		// Promise resolve on success
		const res = await Actions.execute( { action : 'pwd', text : ' ' } );
		assert.ok( res, 'pwd resolved' );

		// Streaming output is launch-time only: pass a listener to receive
		// actionEvent (stdout/stderr/outputDirectory) messages for the run.
		const chunks = [];
		const srun = Actions.execute( { action : 'pwd', text : ' ' }, {
			listener : msg => { if ( msg.type === 'stdout' ) chunks.push( msg.data ); }
		} );
		await srun;
		assert.ok( await waitFor( () => chunks.join( '' ).trim().length > 0 ),
			'received stdout stream (' + chunks.join( '' ).trim() + ')' );

		// Cached actions stream nothing live: the server returns status 'CACHED'
		// and desk-web must replay the persisted action.log to the listener.
		await Actions.execute( { action : 'pwd', text : ' ' } ); // prime the cache
		const cached = [];
		const crun = Actions.execute( { action : 'pwd', text : ' ' }, {
			listener : msg => {
				if ( msg.type === 'outputDirectory' ) cached.push( 'dir:' + !!msg.data );
				else if ( msg.type === 'stdout' ) cached.push( msg.data );
			}
		} );
		const cres = await crun;
		assert.strictEqual( cres.status, 'CACHED', 'second pwd is cached' );
		assert.ok( await waitFor( () => cached.some( s => s === 'dir:true' ) ), 'replayed outputDirectory' );
		assert.ok( await waitFor( () => cached.some( s => s.includes( '/' ) ) ),
			'replayed stdout from action.log (' + cached.join( '' ).trim() + ')' );

		// The desk-web test pages are served by the desk server at /web/... via
		// the "web" dataDir declared in desk/extensions/desk-web.json.
		const auth = 'Basic ' + Buffer.from( process.env.USER + ':password' ).toString( 'base64' );
		const page = await fetch( baseURL + 'web/example-01-actions.html', { headers : { Authorization : auth } } );
		assert.strictEqual( page.status, 200, 'example page served at /web/' );
		const html = await page.text();
		assert.ok( html.includes( 'desk-web.mjs' ), 'page imports ./desk-web.mjs' );

		const bundle = await fetch( baseURL + 'web/desk-web.mjs', { headers : { Authorization : auth } } );
		assert.strictEqual( bundle.status, 200, 'bundle served at /web/desk-web.mjs' );

		// Promise reject + kill functionality
		const run = Actions.execute( { action : 'sleep', time_in_seconds : 10 }, { listener : () => {} } );
		setTimeout( () => run.kill(), 500 );
		await assert.rejects( run, err => err.killed === true || /killed/.test( err.message ) );

		// Temporary access key : issue a short-lived key, reconnect using ONLY
		// the key (no username/password anywhere), then revoke it at will.
		// Placed last so the pwd cache state of the streaming checks above is
		// exactly the one the original test relies on.
		const inactive = await Actions.getAccessKeyStatus();
		assert.strictEqual( inactive.status, 'inactive', 'no key at start' );

		const issued = await Actions.issueAccessKey( 0.2 );
		assert.strictEqual( issued.status, 'active', 'issue activates the key' );
		assert.ok( /^[0-9a-f]{64}$/.test( issued.token ), 'token is a 256-bit hex key' );

		// Reconnect with the key as the only credential.
		Actions.disconnect();
		await Actions.connect( { baseURL, accessKey : issued.token } );
		assert.strictEqual( Actions.isConnected(), true, 'connected with access key only' );
		assert.strictEqual( Actions.isConnected(), true, 'connected with access key only' );
		const viaKey = await Actions.execute( { action : 'cpuLoad' } );
		assert.ok( viaKey, 'action runs over a key-authenticated session' );
		const active = await Actions.getAccessKeyStatus();
		assert.strictEqual( active.status, 'active', 'status visible through the key session' );
		assert.ok( active.remainingMs > 0 && active.expiresAt, 'status carries expiry' );

		// Revoke at will (owner session), then verify the key is dead both over
		// plain HTTP and over the socket handshake.
		Actions.disconnect();
		await Actions.connect( { baseURL, username : process.env.USER, password : 'password' } );
		const revoked = await Actions.revokeAccessKey();
		assert.strictEqual( revoked.status, 'revoked' );
		const after = await Actions.getAccessKeyStatus();
		assert.strictEqual( after.status, 'inactive', 'status inactive after revoke' );
		const http = await fetch( baseURL + 'web/', { headers : { Authorization : 'Bearer ' + issued.token } } );
		assert.strictEqual( http.status, 401, 'revoked key is refused over HTTP' );

		Actions.disconnect();
		await Actions.connect( { baseURL, accessKey : issued.token } );
		await new Promise( r => setTimeout( r, 800 ) ); // let the server-side rejection disconnect us
		assert.strictEqual( Actions.isConnected(), false, 'revoked key cannot hold a session' );
		Actions.disconnect();

		console.log( 'integration ok (server log tail):\n' + serverLog.split( '\n' ).slice( -3 ).join( '\n' ) );
	} catch ( e ) {
		failed = true;
		console.error( 'integration FAILED :', e );
	} finally {
		lib && lib.Actions && lib.Actions.disconnect && lib.Actions.disconnect();
		child.kill();
		rmSync( rootDir, { recursive : true, force : true } );
	}
	// Fast-exit without masking: lingering client handles would otherwise keep
	// the runner alive ~100s. Non-zero exit reports the failure to the runner.
	process.exit( failed ? 1 : 0 );
} );
