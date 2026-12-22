import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Actions, FileSystem } from '../src/index.js';

test( 'electron transport connects to desk-base, executes actions, and reads file:// URLs', async () => {
	const tmpDir = fs.mkdtempSync( path.join( os.tmpdir(), 'desk-web-electron-' ) );
	const rootDir = tmpDir + path.sep;
	const testFile = path.join( tmpDir, 'hello.txt' );
	fs.writeFileSync( testFile, 'hello from disk', 'utf8' );

	const prevWindow = globalThis.window;
	const prevDocument = globalThis.document;
	const prevFetch = globalThis.fetch;

	let logToConsoleArg = null;
	let emitLogArgs = [];
	let promptCalls = [];
	let executedParams = null;

	class MockDeskBase extends EventEmitter {
		getRootDir () { return rootDir; }
		getSettings () { return { version : 1, actions : { ls : { lib : 'base' } } }; }
		setLogToConsole ( val ) { logToConsoleArg = val; }
		setEmitLog ( val ) { emitLogArgs.push( val ); }
		execute ( params ) {
			executedParams = params;
			queueMicrotask( () => {
				this.emit( 'action started', params );
				this.emit( 'action finished', { handle : params.handle, stdout : '[{"name":"hello.txt"}]' } );
			} );
		}
	}

	const deskBase = new MockDeskBase();
	const mockElectron = {
		ipcRenderer : {
			sendSync ( channel, args ) {
				promptCalls.push( { channel, args } );
				return 'user-input';
			}
		}
	};

	globalThis.document = { cookie : '' };
	globalThis.fetch = () => { throw new Error( 'fetch must not be called for file:// URLs' ); };
	globalThis.window = {
		location : { protocol : 'file:', origin : 'null', href : 'file:///app/index.html' },
		require ( id ) {
			if ( id === 'desk-base' ) return deskBase;
			if ( id === 'electron' ) return mockElectron;
			if ( id === 'fs' ) return fs;
			const err = new Error( "Cannot find module '" + id + "'" );
			err.code = 'MODULE_NOT_FOUND';
			throw err;
		}
	};

	try {
		await Actions.connect();
		assert.equal( Actions.getEngine(), 'electron' );
		assert.equal( Actions.getBaseURL(), 'file://' + rootDir );
		assert.equal( Actions.isConnected(), true );
		assert.equal( logToConsoleArg, false );

		await Actions.init();

		const promptResult = globalThis.window.prompt( 'Title', 'default' );
		assert.equal( promptResult, 'user-input' );
		assert.deepEqual( promptCalls, [ { channel : 'prompt', args : { title : 'Title', val : 'default' } } ] );

		const res = await Actions.execute( { action : 'ls', directory : 'data', stdout : true } );
		assert.equal( executedParams.action, 'ls' );
		assert.equal( res.stdout, '[{"name":"hello.txt"}]' );

		const receivedLogs = [];
		const receivedSettings = [];
		const onLog = msg => receivedLogs.push( msg );
		const onUpdated = s => receivedSettings.push( s );
		Actions.on( 'log', onLog );
		Actions.on( 'actions updated', onUpdated );
		Actions.setEmitLog( true );
		deskBase.emit( 'log', 'hello log' );
		deskBase.emit( 'actions updated', { version : 2, actions : {} } );
		Actions.setEmitLog( false );
		Actions.off( 'log', onLog );
		Actions.off( 'actions updated', onUpdated );
		assert.deepEqual( emitLogArgs, [ true, false ] );
		assert.deepEqual( receivedLogs, [ 'hello log' ] );
		assert.deepEqual( receivedSettings, [ { version : 2, actions : {} } ] );

		assert.equal( FileSystem.getBaseURL(), 'file://' + rootDir );
		const content = await FileSystem.readFile( 'hello.txt' );
		assert.equal( content, 'hello from disk' );

		Actions.disconnect();
		assert.equal( deskBase.listenerCount( 'action finished' ), 0 );
		assert.equal( deskBase.listenerCount( 'action started' ), 0 );
		assert.equal( deskBase.listenerCount( 'actions updated' ), 0 );
		assert.equal( deskBase.listenerCount( 'actionEvent' ), 0 );
		assert.equal( deskBase.listenerCount( 'log' ), 0 );
		assert.equal( Actions.isConnected(), false );
	} finally {
		Actions.disconnect();
		globalThis.window = prevWindow;
		globalThis.document = prevDocument;
		globalThis.fetch = prevFetch;
		fs.rmSync( tmpDir, { recursive : true, force : true } );
	}
} );
